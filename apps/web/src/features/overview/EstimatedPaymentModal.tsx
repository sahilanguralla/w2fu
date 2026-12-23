import CloseIcon from '@mui/icons-material/Close';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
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
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { useEffect, useRef, useState } from 'react';
import { addEstimatedPayment, getErrorMessage } from '../../api/client';
import { formatDollarsInput, parseDollarsToCents } from '../../shared/formatters';
import { getDefaultPaymentDate } from './overview-helpers';

export interface EstimatedPaymentModalProps {
  isOpen: boolean;
  taxYear: number;
  jurisdictions: { key: string; label: string }[];
  initialJurisdiction?: string;
  initialQuarter?: number | null;
  initialAmountCents?: number | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

export default function EstimatedPaymentModal({
  isOpen,
  taxYear,
  jurisdictions,
  initialJurisdiction,
  initialQuarter = null,
  initialAmountCents = null,
  onClose,
  onSaved,
}: EstimatedPaymentModalProps) {
  const [jurisdiction, setJurisdiction] = useState('federal');
  const [paymentDate, setPaymentDate] = useState(() => getDefaultPaymentDate(taxYear));
  const [quarter, setQuarter] = useState('');
  const [amountInput, setAmountInput] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!justOpened) {
      return;
    }
    const fallbackJur = jurisdictions[0]?.key || 'federal';
    const nextJur =
      initialJurisdiction && jurisdictions.some((j) => j.key === initialJurisdiction)
        ? initialJurisdiction
        : fallbackJur;
    setJurisdiction(nextJur);
    setPaymentDate(getDefaultPaymentDate(taxYear));
    setQuarter(initialQuarter ? String(initialQuarter) : '');
    setAmountInput(
      initialAmountCents && initialAmountCents > 0 ? formatDollarsInput(initialAmountCents) : '',
    );
    setNotes('');
    setError('');
  }, [isOpen, taxYear, jurisdictions, initialJurisdiction, initialQuarter, initialAmountCents]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');

    const trimmedDate = paymentDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
      setError('Enter a valid payment date (YYYY-MM-DD).');
      return;
    }

    const trimmedAmount = amountInput.trim();
    const amountCents = parseDollarsToCents(trimmedAmount);
    if (!trimmedAmount || amountCents <= 0) {
      setError('Enter a payment amount greater than $0.00.');
      return;
    }

    setSubmitting(true);
    try {
      await addEstimatedPayment({
        tax_year: taxYear,
        jurisdiction,
        payment_date: trimmedDate,
        amount_cents: amountCents,
        quarter: quarter ? Number.parseInt(quarter, 10) : null,
        notes: notes.trim() || null,
      });
      await onSaved();
      onClose();
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to record estimated payment.'));
    } finally {
      setSubmitting(false);
    }
  }

  function handleDialogClose() {
    if (!submitting) {
      onClose();
    }
  }

  return (
    <Dialog
      open={isOpen}
      onClose={handleDialogClose}
      fullWidth
      maxWidth="sm"
      aria-labelledby="estimated-payment-modal-title"
    >
      <DialogTitle
        id="estimated-payment-modal-title"
        sx={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 2,
          pb: 1.5,
        }}
      >
        <Box>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{
              display: 'block',
              textTransform: 'uppercase',
              letterSpacing: '0.06em',
              fontWeight: 700,
            }}
          >
            Direct Payments · {taxYear}
          </Typography>
          <Typography component="span" variant="h6" sx={{ fontWeight: 700 }}>
            Record Estimated Tax Payment
          </Typography>
        </Box>
        <IconButton
          onClick={handleDialogClose}
          disabled={submitting}
          aria-label="Close payment dialog"
          size="small"
          sx={{ mt: -0.5, mr: -0.5 }}
        >
          <CloseIcon fontSize="small" />
        </IconButton>
      </DialogTitle>

      <Box component="form" onSubmit={handleSubmit} noValidate>
        <DialogContent dividers>
          <Stack spacing={2.25}>
            {error ? (
              <Alert severity="error" role="alert">
                {error}
              </Alert>
            ) : null}

            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
                gap: 2,
              }}
            >
              <FormControl fullWidth size="small" disabled={submitting}>
                <InputLabel id="modal-pmt-jurisdiction-label">Jurisdiction</InputLabel>
                <Select
                  labelId="modal-pmt-jurisdiction-label"
                  id="modal-pmt-jurisdiction"
                  label="Jurisdiction"
                  value={jurisdiction}
                  onChange={(e) => setJurisdiction(String(e.target.value))}
                >
                  {jurisdictions.map(({ key, label }) => (
                    <MenuItem key={key} value={key}>
                      {label}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>

              <FormControl fullWidth size="small" disabled={submitting}>
                <InputLabel id="modal-pmt-quarter-label" shrink>
                  Quarter Label
                </InputLabel>
                <Select
                  labelId="modal-pmt-quarter-label"
                  id="modal-pmt-quarter"
                  label="Quarter Label"
                  value={quarter}
                  displayEmpty
                  notched
                  onChange={(e) => setQuarter(String(e.target.value))}
                >
                  <MenuItem value="">Auto (from date)</MenuItem>
                  <MenuItem value="1">Q1</MenuItem>
                  <MenuItem value="2">Q2</MenuItem>
                  <MenuItem value="3">Q3</MenuItem>
                  <MenuItem value="4">Q4</MenuItem>
                </Select>
              </FormControl>
            </Box>

            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
                gap: 2,
              }}
            >
              <TextField
                id="modal-pmt-amount"
                label="Amount ($)"
                type="text"
                placeholder="e.g. 5000.00"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                disabled={submitting}
                required
                fullWidth
                size="small"
                slotProps={{ htmlInput: { inputMode: 'decimal' } }}
              />

              <TextField
                id="modal-pmt-date"
                label="Payment Date"
                type="date"
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
                disabled={submitting}
                required
                fullWidth
                size="small"
                slotProps={{ inputLabel: { shrink: true } }}
              />
            </Box>

            <Typography variant="caption" color="text.secondary">
              IRS and state agencies credit quarterly payments by the actual payment date.
            </Typography>

            <TextField
              id="modal-pmt-notes"
              label="Notes"
              type="text"
              placeholder="Optional confirmation # or memo"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={submitting}
              fullWidth
              size="small"
            />
          </Stack>
        </DialogContent>

        <DialogActions sx={{ px: 3, py: 2 }}>
          <Button
            type="button"
            variant="outlined"
            color="inherit"
            onClick={handleDialogClose}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button type="submit" variant="contained" disabled={submitting}>
            {submitting ? 'Saving...' : 'Save Payment'}
          </Button>
        </DialogActions>
      </Box>
    </Dialog>
  );
}
