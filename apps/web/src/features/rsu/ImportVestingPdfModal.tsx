import AddIcon from '@mui/icons-material/Add';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import CloseIcon from '@mui/icons-material/Close';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Collapse from '@mui/material/Collapse';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type {
  GrantOwnerRole,
  RsuVestingCadenceHint,
  RsuVestingImportSource,
  RsuVestingPdfConfirmGrantInput,
  RsuVestingPdfConfirmResponse,
  RsuVestingPdfFormat,
  RsuVestingPdfPreviewGrant,
  RsuVestingPdfPreviewResponse,
} from '@w2fu/shared';
import React, { useEffect, useMemo, useState } from 'react';
import {
  confirmRsuVestingImport,
  getErrorMessage,
  isUnauthorizedError,
  type OwnerLabels,
  previewRsuVestingDocument,
  previewRsuVestingPdf,
} from '../../api/client';
import { ResponsiveTableBox } from '../../shared/components/UiPrimitives';
import {
  formatBytes,
  formatCurrency,
  formatDollarsInput,
  parseDollarsToCents,
} from '../../shared/formatters';

const MAX_CLIENT_PDF_BYTES = 25 * 1024 * 1024;

type EditableCadence = 'quarterly' | 'monthly' | 'annual';

interface EditableVestRow {
  rowKey: string;
  vest_date: string;
  shares: string;
}

interface EditableGrantDraft {
  draftKey: string;
  grant_label: string;
  grant_date: string | null;
  owner: GrantOwnerRole;
  ticker: string;
  sharePriceInput: string;
  existing_grant_id: number | null;
  live_price_cents: number | null;
  source: RsuVestingImportSource;
  cadence: EditableCadence;
  vestDayInput: string;
  expanded: boolean;
  vests: EditableVestRow[];
}

export interface ImportVestingPdfModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (result: RsuVestingPdfConfirmResponse) => void | Promise<void>;
  ownerLabels?: OwnerLabels;
  initialDocumentId?: string | null;
  onUnauthorized?: () => void;
}

function normalizeCadence(hint: RsuVestingCadenceHint): EditableCadence {
  if (hint === 'monthly' || hint === 'annual') return hint;
  return 'quarterly';
}

function extractDayOfMonth(isoDate: string | undefined): string {
  if (!isoDate || isoDate.length < 10) return '15';
  const d = Number.parseInt(isoDate.slice(8, 10), 10);
  if (!Number.isInteger(d) || d < 1 || d > 28) return '15';
  return String(d);
}

function addMonthsClampedIso(baseIso: string, months: number, targetDay: number): string {
  const [y = 2026, m = 1] = baseIso.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  const lastDay = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  const clampedDay = Math.max(1, Math.min(targetDay, lastDay));
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function sumGrantShares(vests: EditableVestRow[]): number {
  let total = 0;
  for (const v of vests) {
    const num = Number(v.shares);
    if (Number.isFinite(num) && num > 0) {
      total += num;
    }
  }
  return Math.round(total * 10000) / 10000;
}

function formatShareNumber(val: number): string {
  const rounded = Math.round(val * 10000) / 10000;
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded
    .toFixed(4)
    .replace(/(\.\d*?[1-9])0+$/, '$1')
    .replace(/\.0+$/, '');
}

function buildEditableGrants(preview: RsuVestingPdfPreviewResponse): EditableGrantDraft[] {
  return preview.grants.map((g: RsuVestingPdfPreviewGrant, idx: number) => {
    const effectivePriceCents = g.live_price_cents ?? g.implied_price_cents;
    const firstDate = g.vests[0]?.vest_date;
    return {
      draftKey: `grant-${idx}-${g.grant_label}`,
      grant_label: g.grant_label,
      grant_date: g.grant_date,
      owner: g.owner,
      ticker: g.ticker,
      sharePriceInput:
        effectivePriceCents !== null && effectivePriceCents !== undefined
          ? formatDollarsInput(effectivePriceCents)
          : '',
      existing_grant_id: g.existing_grant_id,
      live_price_cents: g.live_price_cents,
      source: g.source,
      cadence: normalizeCadence(g.cadence_hint),
      vestDayInput: extractDayOfMonth(firstDate),
      expanded: preview.grants.length <= 2,
      vests: g.vests.map((v, vIdx) => ({
        rowKey: `vest-${idx}-${vIdx}-${v.vest_date}`,
        vest_date: v.vest_date,
        shares: v.shares,
      })),
    };
  });
}

function formatBadgeMeta(format: RsuVestingPdfFormat): {
  label: string;
  color: 'success' | 'warning' | 'info' | 'default';
} {
  if (format === 'vesting_schedule') {
    return { label: 'Exact PDF Schedule', color: 'success' };
  }
  if (format === 'account_summary') {
    return { label: 'Inferred Cadence', color: 'warning' };
  }
  if (format === 'llm_extracted') {
    return { label: 'LLM Extracted', color: 'info' };
  }
  return { label: 'No Schedule Detected', color: 'default' };
}

export default function ImportVestingPdfModal({
  open,
  onClose,
  onImported,
  ownerLabels,
  initialDocumentId = null,
  onUnauthorized,
}: ImportVestingPdfModalProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<RsuVestingPdfPreviewResponse | null>(null);
  const [grants, setGrants] = useState<EditableGrantDraft[]>([]);

  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      setSelectedFile(null);
      setLoadingPreview(false);
      setSaving(false);
      setError('');
      setPreview(null);
      setGrants([]);
    }
  }

  useEffect(() => {
    if (!open || !initialDocumentId) {
      return undefined;
    }

    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      setLoadingPreview(true);
      setError('');
      try {
        const res = await previewRsuVestingDocument(initialDocumentId);
        if (cancelled) return;
        setPreview(res);
        setGrants(buildEditableGrants(res));
      } catch (err: unknown) {
        if (cancelled) return;
        if (isUnauthorizedError(err)) {
          onUnauthorized?.();
          return;
        }
        setError(getErrorMessage(err, 'Failed to extract RSU schedule from document.'));
      } finally {
        if (!cancelled) {
          setLoadingPreview(false);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [initialDocumentId, onUnauthorized, open]);

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    setError('');
    const file = event.target.files && event.target.files[0] ? event.target.files[0] : null;
    setSelectedFile(file);
  }

  async function handlePreviewUpload(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (!selectedFile) {
      setError('Please select a Shareworks PDF file to preview.');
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

    setLoadingPreview(true);
    try {
      const res = await previewRsuVestingPdf(selectedFile);
      setPreview(res);
      setGrants(buildEditableGrants(res));
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to preview Shareworks PDF.'));
    } finally {
      setLoadingPreview(false);
    }
  }

  function updateGrantField<K extends keyof EditableGrantDraft>(
    draftKey: string,
    field: K,
    value: EditableGrantDraft[K],
  ) {
    setGrants((prev) => prev.map((g) => (g.draftKey === draftKey ? { ...g, [field]: value } : g)));
  }

  function removeGrant(draftKey: string) {
    setGrants((prev) => prev.filter((g) => g.draftKey !== draftKey));
  }

  function updateVestField(
    draftKey: string,
    rowKey: string,
    field: 'vest_date' | 'shares',
    value: string,
  ) {
    setGrants((prev) =>
      prev.map((g) => {
        if (g.draftKey !== draftKey) return g;
        return {
          ...g,
          vests: g.vests.map((v) => (v.rowKey === rowKey ? { ...v, [field]: value } : v)),
        };
      }),
    );
  }

  function removeVestRow(draftKey: string, rowKey: string) {
    setGrants((prev) =>
      prev.map((g) =>
        g.draftKey === draftKey ? { ...g, vests: g.vests.filter((v) => v.rowKey !== rowKey) } : g,
      ),
    );
  }

  function addVestRow(draftKey: string) {
    const baseDate = preview?.as_of_date || new Date().toISOString().slice(0, 10);
    setGrants((prev) =>
      prev.map((g) => {
        if (g.draftKey !== draftKey) return g;
        const lastDate = g.vests[g.vests.length - 1]?.vest_date || baseDate;
        const stepMonths = g.cadence === 'monthly' ? 1 : g.cadence === 'annual' ? 12 : 3;
        const day = Number.parseInt(g.vestDayInput, 10) || 15;
        const nextDate = addMonthsClampedIso(lastDate, stepMonths, Math.max(1, Math.min(28, day)));
        const nextRow: EditableVestRow = {
          rowKey: `vest-added-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          vest_date: nextDate,
          shares: '',
        };
        return {
          ...g,
          expanded: true,
          vests: [...g.vests, nextRow],
        };
      }),
    );
  }

  function handleRegenerateCadence(draftKey: string) {
    const cutoff = preview?.as_of_date || new Date().toISOString().slice(0, 10);
    setGrants((prev) =>
      prev.map((g) => {
        if (g.draftKey !== draftKey) return g;
        const totalShares = sumGrantShares(g.vests);
        if (totalShares <= 0) return g;

        const stepMonths = g.cadence === 'monthly' ? 1 : g.cadence === 'annual' ? 12 : 3;
        const rawDay = Number.parseInt(g.vestDayInput, 10);
        const day = Number.isInteger(rawDay) ? Math.max(1, Math.min(28, rawDay)) : 15;

        // Keep existing horizon length (~years remaining) or default to 4 years
        const existingCount = Math.max(1, g.vests.length);
        const defaultCount = g.cadence === 'monthly' ? 24 : g.cadence === 'annual' ? 4 : 8;
        const targetCount = Math.min(
          48,
          Math.max(1, g.cadence === 'monthly' ? Math.max(existingCount, 12) : defaultCount),
        );

        let cursor = `${cutoff.slice(0, 7)}-${String(day).padStart(2, '0')}`;
        if (cursor <= cutoff) {
          cursor = addMonthsClampedIso(cursor, stepMonths, day);
        }
        while (cursor <= cutoff) {
          cursor = addMonthsClampedIso(cursor, stepMonths, day);
        }

        const useIntegers = Number.isInteger(totalShares) && totalShares >= targetCount;
        const base = useIntegers
          ? Math.floor(totalShares / targetCount)
          : Math.floor((totalShares / targetCount) * 10000) / 10000;

        const nextVests: EditableVestRow[] = [];
        if (base <= 0) {
          nextVests.push({
            rowKey: `regen-${Date.now()}-0`,
            vest_date: cursor,
            shares: formatShareNumber(totalShares),
          });
        } else {
          let allocated = 0;
          for (let i = 0; i < targetCount; i += 1) {
            const isLast = i === targetCount - 1;
            const tranche = isLast ? Math.round((totalShares - allocated) * 10000) / 10000 : base;
            allocated = Math.round((allocated + tranche) * 10000) / 10000;
            nextVests.push({
              rowKey: `regen-${Date.now()}-${i}`,
              vest_date: cursor,
              shares: formatShareNumber(tranche),
            });
            cursor = addMonthsClampedIso(cursor, stepMonths, day);
          }
        }

        return {
          ...g,
          vestDayInput: String(day),
          vests: nextVests,
        };
      }),
    );
  }

  const summaryStats = useMemo(() => {
    let totalShares = 0;
    let totalValueCents = 0;
    let totalVests = 0;
    for (const g of grants) {
      const gShares = sumGrantShares(g.vests);
      totalShares += gShares;
      totalVests += g.vests.length;
      const cleanedPrice = g.sharePriceInput.replaceAll('$', '').replaceAll(',', '').trim();
      if (cleanedPrice && Number.isFinite(Number(cleanedPrice))) {
        const pxCents = Math.max(0, parseDollarsToCents(cleanedPrice));
        totalValueCents += Math.round(gShares * pxCents);
      }
    }
    return {
      totalShares: Math.round(totalShares * 10000) / 10000,
      totalValueCents,
      totalVests,
    };
  }, [grants]);

  async function handleConfirmSave() {
    setError('');
    if (grants.length === 0) {
      setError('No grants to import.');
      return;
    }

    const payloadGrants: RsuVestingPdfConfirmGrantInput[] = [];
    for (const g of grants) {
      const label = g.grant_label.trim();
      if (!label) {
        setError('Every grant must have a Grant No. / label.');
        return;
      }
      if (g.vests.length === 0) {
        setError(`Grant "${label}" must have at least one future vest row.`);
        return;
      }

      const cleanedPrice = g.sharePriceInput.replaceAll('$', '').replaceAll(',', '').trim();
      let assumedPriceCents: number | null = null;
      if (cleanedPrice) {
        const num = Number(cleanedPrice);
        if (!Number.isFinite(num) || num < 0) {
          setError(`Grant "${label}" has an invalid share price.`);
          return;
        }
        assumedPriceCents = parseDollarsToCents(cleanedPrice);
      }

      const validatedVests: { vest_date: string; shares: string }[] = [];
      for (const v of g.vests) {
        const dt = v.vest_date.trim();
        const sh = v.shares.trim();
        const shNum = Number(sh);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) {
          setError(`Grant "${label}" has an invalid vest date "${dt || '(blank)'}".`);
          return;
        }
        if (!sh || !Number.isFinite(shNum) || shNum <= 0) {
          setError(`Grant "${label}" on ${dt} must have a positive share count.`);
          return;
        }
        validatedVests.push({ vest_date: dt, shares: sh });
      }

      payloadGrants.push({
        grant_label: label,
        grant_date: g.grant_date,
        owner: g.owner,
        ticker: g.ticker.trim().toUpperCase(),
        assumed_share_price_cents: assumedPriceCents,
        vests: validatedVests,
      });
    }

    setSaving(true);
    try {
      const res = await confirmRsuVestingImport({
        grants: payloadGrants,
        replace_projected: true,
      });
      await onImported(res);
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to save RSU vesting schedule.'));
    } finally {
      setSaving(false);
    }
  }

  const busy = loadingPreview || saving;
  const badge = preview ? formatBadgeMeta(preview.format_detected) : null;

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      maxWidth="md"
      fullWidth
      aria-labelledby="import-vesting-pdf-title"
      data-testid="import-vesting-pdf-modal"
    >
      <DialogTitle
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2 }}
      >
        <Typography id="import-vesting-pdf-title" variant="h6" component="span">
          Import Shareworks Vesting Schedule
        </Typography>
        <IconButton
          size="small"
          onClick={onClose}
          disabled={busy}
          aria-label="Close Shareworks vesting import dialog"
        >
          <CloseIcon />
        </IconButton>
      </DialogTitle>

      <DialogContent dividers>
        <Stack spacing={2}>
          {error ? (
            <Alert severity="error" role="alert" onClose={() => setError('')}>
              {error}
            </Alert>
          ) : null}

          {loadingPreview && !preview ? (
            <Box sx={{ py: 5, textAlign: 'center' }}>
              <CircularProgress size={28} />
              <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
                Inspecting Shareworks PDF and extracting unvested schedule...
              </Typography>
            </Box>
          ) : !preview ? (
            <Box component="form" id="vesting-pdf-upload-form" onSubmit={handlePreviewUpload}>
              <Stack spacing={2}>
                <Alert severity="info">
                  In Solium Shareworks / Morgan Stanley at Work, download either a{' '}
                  <strong>Vesting Schedule / Grant Detail PDF</strong> (exact future vest dates) or
                  an <strong>Account Summary PDF</strong> (unvested share totals with editable
                  inferred cadence). The PDF is previewed in memory and nothing is saved until you
                  confirm.
                </Alert>

                <Paper
                  variant="outlined"
                  sx={{
                    p: 3,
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
                    disabled={busy}
                    data-testid="vesting-pdf-file-btn"
                  >
                    {selectedFile ? 'Choose Another PDF' : 'Select Shareworks PDF'}
                    <Box
                      component="input"
                      id="vesting-pdf-file-input"
                      type="file"
                      accept=".pdf,application/pdf"
                      onChange={handleFileChange}
                      disabled={busy}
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
            </Box>
          ) : (
            <Stack spacing={2}>
              {/* Preview Summary Bar */}
              <Paper variant="outlined" sx={{ p: 1.75, bgcolor: 'action.hover' }}>
                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  spacing={1.5}
                  sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
                >
                  <Stack
                    direction="row"
                    spacing={1}
                    useFlexGap
                    sx={{ flexWrap: 'wrap', alignItems: 'center' }}
                  >
                    {badge ? (
                      <Chip
                        label={badge.label}
                        color={badge.color}
                        size="small"
                        data-testid="vesting-preview-format-chip"
                      />
                    ) : null}
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      {preview.filename}
                    </Typography>
                  </Stack>

                  <Stack direction="row" spacing={2} useFlexGap sx={{ flexWrap: 'wrap' }}>
                    <Typography variant="body2" className="mono-value">
                      <strong>{formatShareNumber(summaryStats.totalShares)}</strong> unvested shares
                    </Typography>
                    <Typography variant="body2" className="mono-value" color="primary.main">
                      Est. Gross: <strong>{formatCurrency(summaryStats.totalValueCents)}</strong>
                    </Typography>
                  </Stack>
                </Stack>
              </Paper>

              {preview.warnings.map((w) => (
                <Alert key={w} severity="warning">
                  {w}
                </Alert>
              ))}

              <Alert severity="info">
                Reconciled past <strong>vested</strong> releases and existing CA/NY workday
                allocations are never modified; only future projected vests for the imported grants
                are updated.
              </Alert>

              {grants.length === 0 ? (
                <Paper variant="outlined" sx={{ p: 3, textAlign: 'center' }}>
                  <Typography variant="body2" color="text.secondary">
                    No unvested future tranches were detected in this PDF. Try uploading a
                    Shareworks Vesting Schedule / Grant Detail PDF or Account Summary PDF with
                    unvested shares.
                  </Typography>
                </Paper>
              ) : (
                grants.map((grant) => {
                  const grantTotalShares = sumGrantShares(grant.vests);
                  return (
                    <Card key={grant.draftKey} variant="outlined">
                      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
                        <Stack spacing={1.5}>
                          <Stack
                            direction={{ xs: 'column', sm: 'row' }}
                            spacing={1}
                            sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
                          >
                            <Stack
                              direction="row"
                              spacing={1}
                              useFlexGap
                              sx={{ flexWrap: 'wrap', alignItems: 'center' }}
                            >
                              <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                                {grant.grant_label || 'Untitled Grant'}
                              </Typography>
                              <Chip
                                size="small"
                                label={`${grant.vests.length} vest${grant.vests.length === 1 ? '' : 's'} · ${formatShareNumber(grantTotalShares)} sh`}
                                variant="outlined"
                              />
                              {grant.existing_grant_id !== null ? (
                                <Chip
                                  size="small"
                                  color="info"
                                  variant="outlined"
                                  label="Existing Grant (CA/NY preserved)"
                                />
                              ) : null}
                              {grant.live_price_cents !== null ? (
                                <Chip
                                  size="small"
                                  color="success"
                                  variant="outlined"
                                  label="Live Quote"
                                />
                              ) : null}
                            </Stack>

                            <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                              <Button
                                size="small"
                                variant="text"
                                endIcon={grant.expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                                onClick={() =>
                                  updateGrantField(grant.draftKey, 'expanded', !grant.expanded)
                                }
                              >
                                {grant.expanded ? 'Hide Vests' : 'Edit Vests'}
                              </Button>
                              {grants.length > 1 ? (
                                <IconButton
                                  size="small"
                                  color="error"
                                  aria-label={`Remove grant ${grant.grant_label}`}
                                  onClick={() => removeGrant(grant.draftKey)}
                                  disabled={busy}
                                >
                                  <DeleteOutlinedIcon fontSize="small" />
                                </IconButton>
                              ) : null}
                            </Stack>
                          </Stack>

                          <Box
                            sx={{
                              display: 'grid',
                              gridTemplateColumns: {
                                xs: 'minmax(0, 1fr)',
                                sm: 'repeat(2, minmax(0, 1fr))',
                                md: 'repeat(4, minmax(0, 1fr))',
                              },
                              gap: 1.5,
                            }}
                          >
                            <TextField
                              label="Grant No."
                              size="small"
                              value={grant.grant_label}
                              onChange={(e) =>
                                updateGrantField(grant.draftKey, 'grant_label', e.target.value)
                              }
                              disabled={busy}
                              fullWidth
                            />
                            <TextField
                              label="Ticker"
                              size="small"
                              placeholder="e.g. ACME"
                              value={grant.ticker}
                              onChange={(e) =>
                                updateGrantField(grant.draftKey, 'ticker', e.target.value)
                              }
                              disabled={busy}
                              fullWidth
                            />
                            <FormControl size="small" fullWidth>
                              <InputLabel id={`owner-label-${grant.draftKey}`}>Owner</InputLabel>
                              <Select<GrantOwnerRole>
                                labelId={`owner-label-${grant.draftKey}`}
                                label="Owner"
                                value={grant.owner}
                                onChange={(e) =>
                                  updateGrantField(
                                    grant.draftKey,
                                    'owner',
                                    e.target.value === 'spouse' ? 'spouse' : 'user',
                                  )
                                }
                                disabled={busy}
                              >
                                <MenuItem value="user">{ownerLabels?.user || 'Primary'}</MenuItem>
                                <MenuItem value="spouse">
                                  {ownerLabels?.spouse || 'Spouse'}
                                </MenuItem>
                              </Select>
                            </FormControl>
                            <TextField
                              label="Share Price ($)"
                              size="small"
                              placeholder="e.g. 60.00"
                              value={grant.sharePriceInput}
                              onChange={(e) =>
                                updateGrantField(grant.draftKey, 'sharePriceInput', e.target.value)
                              }
                              disabled={busy}
                              fullWidth
                            />
                          </Box>

                          {grant.source === 'inferred_cadence' ? (
                            <Stack
                              direction={{ xs: 'column', sm: 'row' }}
                              spacing={1.25}
                              sx={{
                                p: 1.25,
                                borderRadius: 1,
                                bgcolor: 'action.hover',
                                alignItems: { sm: 'center' },
                              }}
                            >
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{ fontWeight: 600 }}
                              >
                                Quick Cadence:
                              </Typography>
                              <FormControl size="small" sx={{ minWidth: 120 }}>
                                <InputLabel id={`cadence-${grant.draftKey}`}>Cadence</InputLabel>
                                <Select<EditableCadence>
                                  labelId={`cadence-${grant.draftKey}`}
                                  label="Cadence"
                                  value={grant.cadence}
                                  onChange={(e) => {
                                    const nextCadence = e.target.value;
                                    if (
                                      nextCadence === 'quarterly' ||
                                      nextCadence === 'monthly' ||
                                      nextCadence === 'annual'
                                    ) {
                                      updateGrantField(grant.draftKey, 'cadence', nextCadence);
                                    }
                                  }}
                                  disabled={busy}
                                >
                                  <MenuItem value="quarterly">Quarterly</MenuItem>
                                  <MenuItem value="monthly">Monthly</MenuItem>
                                  <MenuItem value="annual">Annual</MenuItem>
                                </Select>
                              </FormControl>
                              <TextField
                                label="Day (1-28)"
                                size="small"
                                type="number"
                                value={grant.vestDayInput}
                                onChange={(e) =>
                                  updateGrantField(grant.draftKey, 'vestDayInput', e.target.value)
                                }
                                slotProps={{ htmlInput: { min: 1, max: 28, step: 1 } }}
                                sx={{ width: 105 }}
                                disabled={busy}
                              />
                              <Button
                                size="small"
                                variant="outlined"
                                startIcon={<AutoFixHighIcon />}
                                onClick={() => handleRegenerateCadence(grant.draftKey)}
                                disabled={busy}
                              >
                                Regenerate Dates
                              </Button>
                            </Stack>
                          ) : null}

                          <Collapse in={grant.expanded} unmountOnExit>
                            <Divider sx={{ mb: 1.5 }} />
                            <ResponsiveTableBox>
                              <Table size="small">
                                <TableHead>
                                  <TableRow>
                                    <TableCell>Vest Date</TableCell>
                                    <TableCell>Shares</TableCell>
                                    <TableCell align="right">Remove</TableCell>
                                  </TableRow>
                                </TableHead>
                                <TableBody>
                                  {grant.vests.map((v) => (
                                    <TableRow key={v.rowKey}>
                                      <TableCell>
                                        <TextField
                                          type="date"
                                          size="small"
                                          value={v.vest_date}
                                          onChange={(e) =>
                                            updateVestField(
                                              grant.draftKey,
                                              v.rowKey,
                                              'vest_date',
                                              e.target.value,
                                            )
                                          }
                                          disabled={busy}
                                        />
                                      </TableCell>
                                      <TableCell>
                                        <TextField
                                          size="small"
                                          value={v.shares}
                                          onChange={(e) =>
                                            updateVestField(
                                              grant.draftKey,
                                              v.rowKey,
                                              'shares',
                                              e.target.value,
                                            )
                                          }
                                          disabled={busy}
                                          sx={{ width: 130 }}
                                        />
                                      </TableCell>
                                      <TableCell align="right">
                                        <IconButton
                                          size="small"
                                          aria-label={`Remove vest on ${v.vest_date}`}
                                          onClick={() => removeVestRow(grant.draftKey, v.rowKey)}
                                          disabled={busy || grant.vests.length <= 1}
                                        >
                                          <DeleteOutlinedIcon fontSize="small" />
                                        </IconButton>
                                      </TableCell>
                                    </TableRow>
                                  ))}
                                </TableBody>
                              </Table>
                            </ResponsiveTableBox>
                            <Box sx={{ mt: 1 }}>
                              <Button
                                size="small"
                                variant="text"
                                startIcon={<AddIcon />}
                                onClick={() => addVestRow(grant.draftKey)}
                                disabled={busy}
                              >
                                Add Tranche
                              </Button>
                            </Box>
                          </Collapse>
                        </Stack>
                      </CardContent>
                    </Card>
                  );
                })
              )}
            </Stack>
          )}
        </Stack>
      </DialogContent>

      <DialogActions
        sx={{ px: 3, py: 2, justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}
      >
        <Box>
          {preview ? (
            <Button
              variant="text"
              onClick={() => {
                setPreview(null);
                setGrants([]);
                setError('');
              }}
              disabled={busy}
            >
              Upload Different PDF
            </Button>
          ) : null}
        </Box>
        <Stack direction="row" spacing={1}>
          <Button variant="outlined" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          {!preview ? (
            <Button
              type="submit"
              form="vesting-pdf-upload-form"
              variant="contained"
              disabled={busy || !selectedFile}
              data-testid="vesting-pdf-preview-submit"
            >
              {loadingPreview ? 'Parsing PDF...' : 'Preview Schedule'}
            </Button>
          ) : (
            <Button
              variant="contained"
              onClick={handleConfirmSave}
              disabled={busy || grants.length === 0 || summaryStats.totalVests === 0}
              data-testid="vesting-pdf-confirm-save"
            >
              {saving
                ? 'Saving...'
                : `Save ${summaryStats.totalVests} Projected Vest${summaryStats.totalVests === 1 ? '' : 's'}`}
            </Button>
          )}
        </Stack>
      </DialogActions>
    </Dialog>
  );
}
