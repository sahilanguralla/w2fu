import CloseIcon from '@mui/icons-material/Close';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { DocumentUploadResponse } from '@w2fu/shared';
import React, { useState } from 'react';
import { getErrorMessage, isUnauthorizedError, uploadDocument } from '../../api/client';
import { formatBytes } from '../../shared/formatters';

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
    <Dialog
      open
      onClose={() => {
        if (!submitting) {
          onClose();
        }
      }}
      maxWidth="sm"
      fullWidth
      aria-labelledby="upload-modal-title"
    >
      <Box component="form" onSubmit={handleSubmit} noValidate>
        <DialogTitle
          sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2 }}
        >
          <Typography id="upload-modal-title" variant="h6" component="span">
            Upload Tax PDF
          </Typography>
          <IconButton
            size="small"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close upload dialog"
          >
            <CloseIcon />
          </IconButton>
        </DialogTitle>

        <DialogContent dividers>
          <Stack spacing={2.5}>
            <Stack
              direction="row"
              spacing={1}
              useFlexGap
              aria-label="Upload processing pipeline"
              sx={{ flexWrap: 'wrap' }}
            >
              <Chip label="1. Extract Text" color="primary" variant="filled" />
              <Chip label="2. Mask PII" variant="outlined" />
              <Chip label="3. Classify Tax Lines" variant="outlined" />
            </Stack>

            {error ? (
              <Alert severity="error" role="alert">
                {error}
              </Alert>
            ) : null}

            <TextField
              id="upload-tax-year"
              label="Tax Year"
              type="number"
              fullWidth
              required
              value={taxYear}
              onChange={(e) => setTaxYear(e.target.value)}
              disabled={submitting}
              slotProps={{
                htmlInput: { min: 2000, max: 2099, step: 1 },
              }}
              helperText={`Target: /${taxYear || 'YYYY'}/uploads/${
                selectedFile ? selectedFile.name : 'statement.pdf'
              }`}
            />

            <Paper
              variant="outlined"
              sx={{
                p: 2.5,
                borderStyle: 'dashed',
                bgcolor: 'action.hover',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 1.5,
                textAlign: 'center',
              }}
            >
              <Button
                component="label"
                variant="outlined"
                startIcon={<CloudUploadIcon />}
                disabled={submitting}
              >
                {selectedFile ? 'Choose Another PDF' : 'Select PDF File'}
                <Box
                  component="input"
                  id="upload-pdf-file"
                  type="file"
                  accept=".pdf,application/pdf"
                  onChange={handleFileChange}
                  disabled={submitting}
                  required
                  sx={{
                    position: 'absolute',
                    width: 1,
                    height: 1,
                    p: 0,
                    m: -1,
                    overflow: 'hidden',
                    clip: 'rect(0, 0, 0, 0)',
                    whiteSpace: 'nowrap',
                    border: 0,
                  }}
                />
              </Button>

              {selectedFile ? (
                <Chip
                  icon={<DescriptionOutlinedIcon />}
                  label={`Selected: ${selectedFile.name} (${formatBytes(selectedFile.size)})`}
                  color="primary"
                  variant="outlined"
                  sx={{ maxWidth: '100%' }}
                />
              ) : (
                <Typography variant="caption" color="text.secondary">
                  Maximum size: 25 MB. PDF format only.
                </Typography>
              )}
            </Paper>
          </Stack>
        </DialogContent>

        <DialogActions sx={{ px: 3, py: 2 }}>
          <Button variant="outlined" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" variant="contained" disabled={submitting}>
            {submitting ? 'Uploading & Extracting...' : 'Upload PDF'}
          </Button>
        </DialogActions>
      </Box>
    </Dialog>
  );
}
