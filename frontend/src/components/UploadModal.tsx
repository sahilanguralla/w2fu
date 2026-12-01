import React, { useEffect, useState } from 'react';
import type { DocumentUploadResponse } from '../../../shared/types';
import { getErrorMessage, isUnauthorizedError, uploadDocument } from '../api';
import { formatBytes } from '../formatters';

const MAX_CLIENT_PDF_BYTES = 25 * 1024 * 1024;

export interface UploadModalProps {
  defaultTaxYear?: number | null;
  onClose: () => void;
  onUploaded: (doc: DocumentUploadResponse) => void | Promise<void>;
  onUnauthorized: () => void;
}

export default function UploadModal({
  defaultTaxYear,
  onClose,
  onUploaded,
  onUnauthorized,
}: UploadModalProps) {
  const initialYear =
    typeof defaultTaxYear === 'number' && defaultTaxYear >= 2000 && defaultTaxYear <= 2099
      ? String(defaultTaxYear)
      : String(Math.min(2099, Math.max(2000, new Date().getFullYear())));

  const [taxYear, setTaxYear] = useState(initialYear);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, submitting]);

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    setError('');
    const file = event.target.files && event.target.files[0] ? event.target.files[0] : null;
    setSelectedFile(file);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsedYear = Number.parseInt(taxYear.trim(), 10);
    if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2099) {
      setError('Tax year must be an integer between 2000 and 2099.');
      return;
    }
    if (!selectedFile) {
      setError('Please select a PDF file to upload.');
      return;
    }
    if (!selectedFile.name.toLowerCase().endsWith('.pdf')) {
      setError('Only .pdf files are supported.');
      return;
    }
    if (selectedFile.size === 0) {
      setError('Selected PDF file is empty.');
      return;
    }
    if (selectedFile.size > MAX_CLIENT_PDF_BYTES) {
      setError('PDF exceeds the 25 MB upload limit.');
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const uploadedDoc = await uploadDocument(selectedFile, parsedYear);
      await onUploaded(uploadedDoc);
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized();
        return;
      }
      setError(getErrorMessage(err, 'Upload failed.'));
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
        aria-labelledby="upload-modal-title"
      >
        <div className="modal-header">
          <h2 id="upload-modal-title" className="modal-title">
            Upload Tax PDF
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close upload dialog"
          >
            Close
          </button>
        </div>

        <form className="form-stack" onSubmit={handleSubmit} noValidate>
          <div className="pipeline-steps" aria-label="Upload processing pipeline">
            <span className="pipeline-step pipeline-step-active">1. Extract Text</span>
            <span className="pipeline-step">2. Mask PII</span>
            <span className="pipeline-step">3. Classify Tax Lines</span>
          </div>

          {error ? (
            <div className="alert alert-error" role="alert">
              <span>{error}</span>
            </div>
          ) : null}

          <div className="field-group">
            <label className="field-label" htmlFor="upload-tax-year">
              Tax Year
            </label>
            <input
              id="upload-tax-year"
              className="text-input"
              type="number"
              min="2000"
              max="2099"
              step="1"
              value={taxYear}
              onChange={(e) => setTaxYear(e.target.value)}
              disabled={submitting}
              required
            />
            <span className="field-hint mono-value">
              Target: /{taxYear || 'YYYY'}/uploads/
              {selectedFile ? selectedFile.name : 'statement.pdf'}
            </span>
          </div>

          <div className="dropzone-box">
            <label className="field-label" htmlFor="upload-pdf-file">
              PDF File
            </label>
            <input
              id="upload-pdf-file"
              className="file-input"
              type="file"
              accept=".pdf,application/pdf"
              onChange={handleFileChange}
              disabled={submitting}
              required
            />
            {selectedFile ? (
              <span className="field-hint">
                Selected: {selectedFile.name} ({formatBytes(selectedFile.size)})
              </span>
            ) : (
              <span className="field-hint">Maximum size: 25 MB. PDF format only.</span>
            )}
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
              {submitting ? 'Uploading & Extracting...' : 'Upload PDF'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
