import React, { useEffect, useRef, useState } from 'react';
import { addEstimatedPayment, getErrorMessage } from '../api';
import { formatDollarsInput, parseDollarsToCents } from '../formatters';
import { getDefaultPaymentDate } from '../overview-helpers';

export interface EstimatedPaymentModalProps {
  isOpen: boolean;
  taxYear: number;
  jurisdictions: Array<{ key: string; label: string }>;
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

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, submitting, onClose]);

  if (!isOpen) {
    return null;
  }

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

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="estimated-payment-modal-title"
      >
        <div className="modal-header">
          <div>
            <div className="section-kicker">Direct Payments · {taxYear}</div>
            <h2 id="estimated-payment-modal-title" className="modal-title">
              Record Estimated Tax Payment
            </h2>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close payment dialog"
          >
            Close
          </button>
        </div>

        <form className="form-stack" onSubmit={handleSubmit} noValidate>
          {error ? (
            <div className="alert alert-error" role="alert">
              <span>{error}</span>
            </div>
          ) : null}

          <div className="two-col-grid">
            <div className="field-group">
              <label className="field-label" htmlFor="modal-pmt-jurisdiction">
                Jurisdiction
              </label>
              <select
                id="modal-pmt-jurisdiction"
                className="select-input"
                value={jurisdiction}
                onChange={(e) => setJurisdiction(e.target.value)}
                disabled={submitting}
              >
                {jurisdictions.map(({ key, label }) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="modal-pmt-quarter">
                Quarter Label
              </label>
              <select
                id="modal-pmt-quarter"
                className="select-input"
                value={quarter}
                onChange={(e) => setQuarter(e.target.value)}
                disabled={submitting}
              >
                <option value="">Auto (from date)</option>
                <option value="1">Q1</option>
                <option value="2">Q2</option>
                <option value="3">Q3</option>
                <option value="4">Q4</option>
              </select>
            </div>
          </div>

          <div className="two-col-grid">
            <div className="field-group">
              <label className="field-label" htmlFor="modal-pmt-amount">
                Amount ($)
              </label>
              <input
                id="modal-pmt-amount"
                type="text"
                inputMode="decimal"
                className="text-input"
                placeholder="e.g. 5000.00"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                disabled={submitting}
                required
              />
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="modal-pmt-date">
                Payment Date
              </label>
              <input
                id="modal-pmt-date"
                type="date"
                className="text-input"
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
                disabled={submitting}
                required
              />
            </div>
          </div>
          <div className="field-hint">
            IRS and state agencies credit quarterly payments by the actual payment date.
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="modal-pmt-notes">
              Notes
            </label>
            <input
              id="modal-pmt-notes"
              type="text"
              className="text-input"
              placeholder="Optional confirmation # or memo"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={submitting}
            />
          </div>

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onClose}
              disabled={submitting}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Saving...' : 'Save Payment'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
