import ArchiveOutlinedIcon from '@mui/icons-material/ArchiveOutlined';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import CheckCircleOutlinedIcon from '@mui/icons-material/CheckCircleOutlined';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import DownloadIcon from '@mui/icons-material/Download';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import NavigateBeforeIcon from '@mui/icons-material/NavigateBefore';
import NavigateNextIcon from '@mui/icons-material/NavigateNext';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import RefreshIcon from '@mui/icons-material/Refresh';
import ReplayIcon from '@mui/icons-material/Replay';
import RestoreFromTrashOutlinedIcon from '@mui/icons-material/RestoreFromTrashOutlined';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip, { type ChipProps } from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Tabs from '@mui/material/Tabs';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import type { DocumentDetailResponse, DocumentRecord, LineItemRecord } from '@w2fu/shared';
import React, { useCallback, useEffect, useState } from 'react';
import {
  confirmLineItem,
  getDocumentDownloadUrl,
  getDocumentLineItems,
  getErrorMessage,
  parseDocument,
} from '../../api/client';
import { ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import {
  buildTaxYearOptions,
  formatBytes,
  formatCurrency,
  formatTimestamp,
  getConfidenceBadge,
  getExtractionBadge,
  getReconciliationBadge,
} from '../../shared/formatters';
import { formatDocumentStatusBadge } from './document-list-helpers';
import ImportVestingPdfModal from '../rsu/ImportVestingPdfModal';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

type InspectorTab = 'line_items' | 'pages';
type ParsingMode = 'deterministic' | 'llm' | null;

interface ParseNotice {
  type: 'error' | 'warning' | 'success';
  text: string;
}

function mapBadgeClassToColor(className: string): ChipProps['color'] {
  if (className.includes('badge-extracted')) return 'success';
  if (className.includes('badge-scanned') || className.includes('badge-warning')) return 'warning';
  if (className.includes('badge-encrypted') || className.includes('badge-error')) return 'error';
  if (className.includes('badge-info')) return 'info';
  if (className.includes('badge-year')) return 'primary';
  return 'default';
}

export interface PdfInspectorProps {
  selectedDocId: string | null;
  detail: DocumentDetailResponse | null;
  loading: boolean;
  revealUnmasked: boolean;
  onToggleReveal: (reveal: boolean) => void;
  onReextract: (docId: string) => void | Promise<void>;
  reextracting: boolean;
  onUpdateTaxYear: (docId: string, nextYear: number | null) => void | Promise<void>;
  updatingYear: boolean;
  initialPageNumber?: number | null;
  onParsed?: () => void | Promise<void>;
  onInspectItem?: (itemId: number) => void;
  seriesTitle?: string | null;
  onBackToSeries?: () => void;
  onArchiveDoc?: (doc: DocumentRecord) => void | Promise<void>;
  onRestoreDoc?: (doc: DocumentRecord) => void | Promise<void>;
  onRequestDeleteDoc?: (doc: DocumentRecord) => void;
  mutatingDocId?: string | null;
}

export default function PdfInspector({
  selectedDocId,
  detail,
  loading,
  revealUnmasked,
  onToggleReveal,
  onReextract,
  reextracting,
  onUpdateTaxYear,
  updatingYear,
  initialPageNumber = null,
  onParsed,
  onInspectItem,
  seriesTitle = null,
  onBackToSeries,
  onArchiveDoc,
  onRestoreDoc,
  onRequestDeleteDoc,
  mutatingDocId = null,
}: PdfInspectorProps) {
  const [selectedPageIdx, setSelectedPageIdx] = useState(0);
  const [draftYear, setDraftYear] = useState('');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('line_items');
  const [lineItems, setLineItems] = useState<LineItemRecord[]>([]);
  const [loadingLineItems, setLoadingLineItems] = useState(false);
  const [parsingMode, setParsingMode] = useState<ParsingMode>(null);
  const [confirmingItemId, setConfirmingItemId] = useState<number | null>(null);
  const [parseNotice, setParseNotice] = useState<ParseNotice | null>(null);
  const [importRsuModalOpen, setImportRsuModalOpen] = useState(false);

  const doc = detail?.document || null;
  const pages = Array.isArray(detail?.pages) ? detail.pages : [];
  const isMasked = detail ? Boolean(detail.masked) : true;

  const [prevSelectedDocId, setPrevSelectedDocId] = useState<string | null>(selectedDocId);
  if (selectedDocId !== prevSelectedDocId) {
    setPrevSelectedDocId(selectedDocId);
    setSelectedPageIdx(0);
    setParseNotice(null);
  }

  const docYearSyncKey = doc ? `${doc.id}:${doc.tax_year ?? ''}` : '';
  const [prevDocYearSyncKey, setPrevDocYearSyncKey] = useState(docYearSyncKey);
  if (docYearSyncKey !== prevDocYearSyncKey) {
    setPrevDocYearSyncKey(docYearSyncKey);
    setDraftYear(
      doc && doc.tax_year !== null && doc.tax_year !== undefined ? String(doc.tax_year) : '',
    );
  }

  const jumpSyncKey =
    initialPageNumber && pages.length > 0
      ? `${selectedDocId ?? ''}:${initialPageNumber}:${pages.length}`
      : '';
  const [prevJumpSyncKey, setPrevJumpSyncKey] = useState('');
  if (jumpSyncKey && jumpSyncKey !== prevJumpSyncKey) {
    setPrevJumpSyncKey(jumpSyncKey);
    const targetNum = Number(initialPageNumber);
    const matchIdx = pages.findIndex((p) => Number(p.page_number) === targetNum);
    if (matchIdx >= 0) {
      setSelectedPageIdx(matchIdx);
    } else if (targetNum >= 1 && targetNum <= pages.length) {
      setSelectedPageIdx(targetNum - 1);
    }
    setInspectorTab('pages');
  } else if (!jumpSyncKey && prevJumpSyncKey !== '') {
    setPrevJumpSyncKey('');
  }

  const loadLineItems = useCallback(async (docId: string | null, reveal: boolean) => {
    if (!docId) {
      setLineItems([]);
      return;
    }
    setLoadingLineItems(true);
    try {
      const data = await getDocumentLineItems(docId, { reveal: Boolean(reveal) });
      setLineItems(Array.isArray(data?.line_items) ? data.line_items : []);
    } catch {
      setLineItems([]);
    } finally {
      setLoadingLineItems(false);
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(() => {
      void loadLineItems(selectedDocId, revealUnmasked);
    });
  }, [selectedDocId, revealUnmasked, doc?.parse_status, doc?.parsed_at, loadLineItems]);

  async function handleParse(useLlm: boolean) {
    if (!doc) {
      return;
    }
    setParsingMode(useLlm ? 'llm' : 'deterministic');
    setParseNotice(null);
    try {
      const result = await parseDocument(doc.id, { use_llm: useLlm });
      const count = result?.line_items_count ?? 0;
      const rawWarnings = Array.isArray(result?.warnings) ? result.warnings : [];
      const hasErrorWarning =
        result?.parse_result_summary?.parse_status === 'error' ||
        rawWarnings.some((w) => typeof w === 'object' && w !== null && w.severity === 'error');
      const warningTexts = rawWarnings
        .map((w) => (typeof w === 'string' ? w : w?.title || w?.message || w?.code || ''))
        .filter(Boolean);
      const noticeType = hasErrorWarning
        ? 'error'
        : warningTexts.length > 0
          ? 'warning'
          : 'success';
      setParseNotice({
        type: noticeType,
        text: `Parsed ${count} line item(s)${
          warningTexts.length > 0 ? ` · ${warningTexts.join(' | ')}` : '.'
        }`,
      });
      await loadLineItems(doc.id, revealUnmasked);
      if (onParsed) {
        await onParsed();
      }
    } catch (err: unknown) {
      setParseNotice({ type: 'error', text: getErrorMessage(err, 'Parse failed.') });
    } finally {
      setParsingMode(null);
    }
  }

  async function handleConfirmItem(itemId: number) {
    if (!doc || confirmingItemId !== null) {
      return;
    }
    setConfirmingItemId(itemId);
    setParseNotice(null);
    try {
      await confirmLineItem(itemId);
      setParseNotice({ type: 'success', text: 'Line item confirmed.' });
      await loadLineItems(doc.id, revealUnmasked);
      if (onParsed) {
        await onParsed();
      }
    } catch (err: unknown) {
      setParseNotice({ type: 'error', text: getErrorMessage(err, 'Failed to confirm line item.') });
    } finally {
      setConfirmingItemId(null);
    }
  }

  function handleJumpPage(pageNum: number | null) {
    if (!pageNum || pages.length === 0) {
      return;
    }
    const targetNum = Number(pageNum);
    const matchIdx = pages.findIndex((p) => Number(p.page_number) === targetNum);
    setSelectedPageIdx(
      matchIdx >= 0 ? matchIdx : Math.max(0, Math.min(pages.length - 1, targetNum - 1)),
    );
    setInspectorTab('pages');
  }

  if (!selectedDocId) {
    return (
      <Paper
        component="section"
        aria-label="PDF structure inspector"
        sx={{ p: 4, textAlign: 'center', minWidth: 0 }}
      >
        <DescriptionOutlinedIcon color="disabled" sx={{ fontSize: 44, mb: 1 }} />
        <Typography variant="h6" sx={{ mb: 0.75 }}>
          Select a PDF statement
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Choose a document from the left sidebar to inspect its metadata, extracted page text, and
          detected tables.
        </Typography>
      </Paper>
    );
  }

  if (loading && !doc) {
    return (
      <Paper
        component="section"
        aria-label="PDF structure inspector"
        sx={{ p: 4, textAlign: 'center', minWidth: 0 }}
      >
        <CircularProgress size={28} sx={{ mb: 1.5 }} />
        <Typography variant="h6">Loading PDF inspection...</Typography>
      </Paper>
    );
  }

  if (!doc) {
    return (
      <Paper
        component="section"
        aria-label="PDF structure inspector"
        sx={{ p: 4, textAlign: 'center', minWidth: 0 }}
      >
        <Typography variant="h6" sx={{ mb: 0.75 }}>
          Document unavailable
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Select another document from the list or refresh via Sync Now.
        </Typography>
      </Paper>
    );
  }

  const currentDocId = doc.id;
  const extBadge = getExtractionBadge(doc.extraction_status);
  const parseBadge = doc.parse_status ? getConfidenceBadge(doc.parse_status) : null;
  const parseMeta =
    doc.parse_metadata_json && typeof doc.parse_metadata_json === 'object'
      ? doc.parse_metadata_json
      : {};
  const hasUnvestedRsuGrants = parseMeta.has_unvested_rsu_grants === true;
  const persistedErrorWarnings = (
    Array.isArray(parseMeta.warnings) ? parseMeta.warnings : []
  ).filter(
    (
      w,
    ): w is {
      code?: string;
      severity?: string;
      title?: string;
      message?: string;
    } =>
      typeof w === 'object' &&
      w !== null &&
      'severity' in w &&
      (w as { severity?: unknown }).severity === 'error',
  );
  const blockedReasonFallback =
    persistedErrorWarnings.length === 0 &&
    parseMeta.blocked_wash_sale_adjusted &&
    typeof parseMeta.blocked_reason === 'string' &&
    parseMeta.blocked_reason.trim()
      ? parseMeta.blocked_reason.trim()
      : null;
  const yearOptions = buildTaxYearOptions(doc.tax_year);
  const currentYearString =
    doc.tax_year !== null && doc.tax_year !== undefined ? String(doc.tax_year) : '';
  const yearDirty = draftYear !== currentYearString;
  const effectivePageIdx = selectedPageIdx >= pages.length ? 0 : selectedPageIdx;
  const activePage = pages[effectivePageIdx] || null;
  const activeTables = Array.isArray(activePage?.tables_json) ? activePage.tables_json : [];

  function handleSaveYear(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextYear = draftYear === '' ? null : Number.parseInt(draftYear, 10);
    onUpdateTaxYear(currentDocId, nextYear);
  }

  const docStatusBadge = formatDocumentStatusBadge(doc.status);
  const isArchived = doc.status !== 'active';
  const isMutatingThisDoc = mutatingDocId === doc.id;

  return (
    <Paper
      component="section"
      aria-label="PDF structure inspector"
      sx={{ p: { xs: 2, sm: 2.5 }, display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}
    >
      {onBackToSeries ? (
        <Box>
          <Button
            type="button"
            size="small"
            variant="text"
            startIcon={<ArrowBackIcon fontSize="small" />}
            onClick={onBackToSeries}
            data-testid="back-to-series-btn"
          >
            {seriesTitle ? `Back to ${seriesTitle}` : 'Back to Group Overview'}
          </Button>
        </Box>
      ) : null}

      <Box
        sx={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 2,
        }}
      >
        <Box sx={{ minWidth: 0, flex: '1 1 280px' }}>
          <Typography variant="h6" sx={{ wordBreak: 'break-word' }}>
            {doc.original_filename}
          </Typography>
          <Typography
            variant="caption"
            color="text.secondary"
            className="mono-value"
            sx={{ display: 'block', mt: 0.25, wordBreak: 'break-all' }}
          >
            {doc.nextcloud_path || doc.folder_path || 'Uploaded locally'}
          </Typography>
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 1, flexWrap: 'wrap' }}>
            <StatusChip label={extBadge.label} color={mapBadgeClassToColor(extBadge.className)} />
            {doc.doc_owner ? (
              <StatusChip label={OWNER_LABELS[doc.doc_owner] || doc.doc_owner} color="info" />
            ) : null}
            {doc.doc_category ? <StatusChip label={doc.doc_category} /> : null}
            {doc.institution ? <StatusChip label={doc.institution} /> : null}
            {parseBadge ? (
              <StatusChip
                label={parseBadge.label}
                color={mapBadgeClassToColor(parseBadge.className)}
              />
            ) : null}
            <StatusChip label={docStatusBadge.label} color={docStatusBadge.color} />
            <StatusChip label={doc.source} />
          </Stack>
        </Box>

        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          {hasUnvestedRsuGrants ? (
            <Button
              size="small"
              variant="outlined"
              color="primary"
              startIcon={<CloudUploadIcon />}
              onClick={() => setImportRsuModalOpen(true)}
              disabled={loading}
              data-testid="inspector-import-rsu-schedule-btn"
            >
              Import Unvested Schedule
            </Button>
          ) : null}
          <Button
            size="small"
            variant="outlined"
            startIcon={<ReplayIcon />}
            onClick={() => handleParse(false)}
            disabled={parsingMode !== null || loading}
          >
            {parsingMode === 'deterministic' ? 'Parsing...' : 'Re-parse'}
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<AutoAwesomeIcon />}
            onClick={() => handleParse(true)}
            disabled={parsingMode !== null || loading}
          >
            {parsingMode === 'llm' ? 'Running LLM...' : 'Parse w/ Local LLM'}
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<RefreshIcon />}
            onClick={() => onReextract(doc.id)}
            disabled={reextracting || loading}
          >
            {reextracting ? 'Re-extracting...' : 'Re-extract'}
          </Button>
          {isArchived && onRestoreDoc ? (
            <Button
              size="small"
              variant="outlined"
              color="success"
              startIcon={<RestoreFromTrashOutlinedIcon />}
              onClick={() => onRestoreDoc(doc)}
              disabled={mutatingDocId !== null || loading}
              data-testid="inspector-restore-btn"
            >
              {isMutatingThisDoc ? 'Restoring...' : 'Restore'}
            </Button>
          ) : !isArchived && onArchiveDoc ? (
            <Button
              size="small"
              variant="outlined"
              startIcon={<ArchiveOutlinedIcon />}
              onClick={() => onArchiveDoc(doc)}
              disabled={mutatingDocId !== null || loading}
              data-testid="inspector-archive-btn"
            >
              {isMutatingThisDoc ? 'Archiving...' : 'Archive'}
            </Button>
          ) : null}
          {onRequestDeleteDoc ? (
            <Button
              size="small"
              variant="outlined"
              color="error"
              startIcon={<DeleteOutlinedIcon />}
              onClick={() => onRequestDeleteDoc(doc)}
              disabled={mutatingDocId !== null || loading}
              data-testid="inspector-delete-btn"
            >
              Delete
            </Button>
          ) : null}
          <Button
            size="small"
            variant="contained"
            component="a"
            href={getDocumentDownloadUrl(doc.id)}
            startIcon={<DownloadIcon />}
          >
            Download PDF
          </Button>
        </Stack>
      </Box>

      {parseNotice ? (
        <Alert severity={parseNotice.type} role="status">
          {parseNotice.text}
        </Alert>
      ) : null}

      {persistedErrorWarnings.map((w) => (
        <Alert
          key={`${w.code || 'err'}-${w.title || ''}-${w.message || ''}`}
          severity="error"
          role="alert"
        >
          {w.title ? <AlertTitle>{w.title}</AlertTitle> : null}
          {w.message || w.title || 'This document was blocked from tax calculations.'}
        </Alert>
      ))}

      {blockedReasonFallback ? (
        <Alert severity="error" role="alert">
          <AlertTitle>Statement Blocked</AlertTitle>
          {blockedReasonFallback}
        </Alert>
      ) : null}

      {doc.extraction_error ? (
        <Alert severity="error" role="alert">
          Extraction error: {doc.extraction_error}
        </Alert>
      ) : null}

      {doc.extraction_status === 'scanned_no_text' ? (
        <Alert severity="warning" role="status">
          No selectable text was extracted from this PDF (likely a scanned image). OCR / LLM
          fallback will handle this in a future phase.
        </Alert>
      ) : null}

      {doc.extraction_status === 'encrypted_pdf' ? (
        <Alert severity="warning" role="status">
          This PDF is password-protected and could not be inspected.
        </Alert>
      ) : null}

      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 2,
          p: 1.5,
          borderRadius: 1.5,
          bgcolor: 'action.hover',
        }}
      >
        <Box
          component="form"
          onSubmit={handleSaveYear}
          sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}
        >
          <FormControl sx={{ minWidth: 140 }}>
            <InputLabel id="inspector-tax-year-label" shrink>
              Tax Year
            </InputLabel>
            <Select
              labelId="inspector-tax-year-label"
              id="inspector-tax-year"
              label="Tax Year"
              value={draftYear}
              displayEmpty
              onChange={(e) => setDraftYear(String(e.target.value))}
              disabled={updatingYear}
            >
              <MenuItem value="">Unassigned</MenuItem>
              {yearOptions.map((y) => (
                <MenuItem key={y} value={String(y)}>
                  {y}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <Button
            type="submit"
            size="small"
            variant="outlined"
            disabled={!yearDirty || updatingYear}
          >
            {updatingYear ? 'Saving...' : 'Save Year'}
          </Button>
        </Box>

        <Stack
          direction="row"
          spacing={1}
          useFlexGap
          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
        >
          <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
            PII Display
          </Typography>
          <ToggleButtonGroup
            size="small"
            exclusive
            value={revealUnmasked ? 'unmasked' : 'masked'}
            aria-label="PII masking mode"
            onChange={(_event, nextMode: 'masked' | 'unmasked' | null) => {
              if (nextMode === 'masked' && revealUnmasked) {
                onToggleReveal(false);
              } else if (nextMode === 'unmasked' && !revealUnmasked) {
                onToggleReveal(true);
              }
            }}
          >
            <ToggleButton value="masked" disabled={loading}>
              <VisibilityOffIcon fontSize="small" sx={{ mr: 0.5 }} />
              Masked PII
            </ToggleButton>
            <ToggleButton value="unmasked" color="warning" disabled={loading}>
              <VisibilityIcon fontSize="small" sx={{ mr: 0.5 }} />
              Reveal Unmasked
            </ToggleButton>
          </ToggleButtonGroup>
          <StatusChip
            label={isMasked ? 'SSN/Account Masked' : 'Unmasked View'}
            color={isMasked ? 'success' : 'warning'}
          />
        </Stack>
      </Box>

      <Accordion variant="outlined" disableGutters sx={{ '&:before': { display: 'none' } }}>
        <AccordionSummary expandIcon={<ExpandMoreIcon />}>
          <Typography variant="subtitle2">
            File Metadata &amp; Integrity ({formatBytes(doc.size_bytes)} · {doc.page_count ?? 0}{' '}
            page{doc.page_count === 1 ? '' : 's'})
          </Typography>
        </AccordionSummary>
        <AccordionDetails>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', md: 'repeat(3, 1fr)' },
              gap: 1.5,
            }}
          >
            <Card>
              <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  FOLDER PATH
                </Typography>
                <Typography
                  variant="body2"
                  className="mono-value"
                  sx={{ mt: 0.25, wordBreak: 'break-all' }}
                >
                  {doc.folder_path || '/'}
                </Typography>
              </CardContent>
            </Card>
            <Card>
              <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  SIZE &amp; PAGES
                </Typography>
                <Typography variant="body2" sx={{ mt: 0.25 }}>
                  {formatBytes(doc.size_bytes)} · {doc.page_count ?? 0} page
                  {doc.page_count === 1 ? '' : 's'}
                </Typography>
              </CardContent>
            </Card>
            <Card>
              <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  EXTRACTED CHARS
                </Typography>
                <Typography variant="body2" className="mono-value" sx={{ mt: 0.25 }}>
                  {(doc.text_char_count ?? 0).toLocaleString()}
                </Typography>
              </CardContent>
            </Card>
            <Card>
              <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  SHA-256
                </Typography>
                <Typography variant="body2" className="mono-value" sx={{ mt: 0.25 }}>
                  {doc.sha256 ? `${String(doc.sha256).slice(0, 16)}...` : 'N/A'}
                </Typography>
              </CardContent>
            </Card>
            <Card>
              <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                  LAST SYNCED
                </Typography>
                <Typography variant="body2" sx={{ mt: 0.25 }}>
                  {formatTimestamp(doc.last_synced_at)}
                </Typography>
              </CardContent>
            </Card>
          </Box>
        </AccordionDetails>
      </Accordion>

      <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs
          value={inspectorTab}
          onChange={(_event, nextTab: InspectorTab) => setInspectorTab(nextTab)}
          aria-label="Inspector content tabs"
        >
          <Tab value="line_items" label={`Parsed Line Items (${lineItems.length})`} />
          <Tab value="pages" label={`Extracted Pages (${pages.length})`} />
        </Tabs>
      </Box>

      {inspectorTab === 'line_items' ? (
        <Box
          component="section"
          aria-label="Parsed line items"
          sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}
        >
          <Box
            sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
          >
            <Typography variant="subtitle1">Parsed Line Items ({lineItems.length})</Typography>
            {loadingLineItems ? (
              <Typography variant="caption" color="text.secondary">
                Loading...
              </Typography>
            ) : null}
          </Box>

          {lineItems.length === 0 ? (
            <Paper variant="outlined" sx={{ p: 2 }}>
              <Typography variant="body2" color="text.secondary">
                No parsed line items yet. Click Re-parse or Parse w/ Local LLM above.
              </Typography>
            </Paper>
          ) : (
            <ResponsiveTableBox>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Label / Category</TableCell>
                    <TableCell>Owner</TableCell>
                    <TableCell>Scope</TableCell>
                    <TableCell align="right">Amount</TableCell>
                    <TableCell>Jurisdictions</TableCell>
                    <TableCell>Status</TableCell>
                    <TableCell>Page</TableCell>
                    <TableCell align="right">Actions</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {lineItems.map((item) => {
                    const conf = getConfidenceBadge(item.confidence_status);
                    const recon = getReconciliationBadge(item.reconciliation_status);
                    const isDimmed =
                      Boolean(item.reconciliation_status) &&
                      item.reconciliation_status !== 'active';
                    const needsConfirm = item.confidence_status === 'needs_confirmation';
                    const isConfirmingThis = confirmingItemId === item.id;

                    return (
                      <TableRow key={item.id} hover sx={isDimmed ? { opacity: 0.6 } : undefined}>
                        <TableCell>
                          <Typography variant="body2" sx={{ fontWeight: 500 }}>
                            {item.label}
                          </Typography>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            className="mono-value"
                          >
                            {item.category}
                          </Typography>
                        </TableCell>
                        <TableCell>{OWNER_LABELS[item.owner] || item.owner || 'user'}</TableCell>
                        <TableCell>{item.amount_scope || 'period'}</TableCell>
                        <TableCell align="right" className="mono-value">
                          {formatCurrency(item.amount_cents)}
                        </TableCell>
                        <TableCell>
                          <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
                            {item.taxable_fed ? <StatusChip label="Fed" color="info" /> : null}
                            {item.taxable_ca ? <StatusChip label="CA" color="info" /> : null}
                            {item.taxable_ny ? <StatusChip label="NY" color="info" /> : null}
                            {item.taxable_fica ? <StatusChip label="FICA" color="info" /> : null}
                          </Stack>
                        </TableCell>
                        <TableCell>
                          <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
                            <StatusChip
                              label={conf.label}
                              color={mapBadgeClassToColor(conf.className)}
                            />
                            <StatusChip
                              label={recon.label}
                              color={mapBadgeClassToColor(recon.className)}
                            />
                          </Stack>
                        </TableCell>
                        <TableCell>
                          {item.page_number ? (
                            <Button
                              size="small"
                              variant="text"
                              onClick={() => handleJumpPage(item.page_number)}
                              sx={{ minWidth: 'auto', px: 0.5 }}
                            >
                              p.{item.page_number}
                            </Button>
                          ) : (
                            '—'
                          )}
                        </TableCell>
                        <TableCell align="right">
                          <Stack direction="row" spacing={0.75} sx={{ justifyContent: 'flex-end' }}>
                            {needsConfirm ? (
                              <Button
                                size="small"
                                variant="contained"
                                color="success"
                                startIcon={<CheckCircleOutlinedIcon />}
                                disabled={confirmingItemId !== null}
                                onClick={() => handleConfirmItem(item.id)}
                              >
                                {isConfirmingThis ? 'Confirming...' : 'Confirm'}
                              </Button>
                            ) : null}
                            <Button
                              size="small"
                              variant="outlined"
                              endIcon={<OpenInNewIcon fontSize="small" />}
                              onClick={() => onInspectItem?.(item.id)}
                            >
                              Inspect
                            </Button>
                          </Stack>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </ResponsiveTableBox>
          )}
        </Box>
      ) : pages.length === 0 ? (
        <Box sx={{ p: 3, textAlign: 'center' }}>
          <Typography variant="subtitle1" sx={{ mb: 0.5 }}>
            No extracted pages stored
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Click Re-extract to run PDF inspection again, or download the raw PDF to view it
            locally.
          </Typography>
        </Box>
      ) : (
        <Stack spacing={2.5}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 1.5,
            }}
          >
            <Stack
              direction="row"
              spacing={0.75}
              useFlexGap
              role="navigation"
              aria-label="PDF pages"
              sx={{ flexWrap: 'wrap' }}
            >
              {pages.map((page, idx) => (
                <Chip
                  key={page.id ?? page.page_number ?? idx}
                  label={`Page ${page.page_number ?? idx + 1}`}
                  clickable
                  color={idx === effectivePageIdx ? 'primary' : 'default'}
                  variant={idx === effectivePageIdx ? 'filled' : 'outlined'}
                  onClick={() => setSelectedPageIdx(idx)}
                  sx={{ fontWeight: 600 }}
                />
              ))}
            </Stack>

            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              <Button
                size="small"
                variant="outlined"
                startIcon={<NavigateBeforeIcon />}
                disabled={effectivePageIdx <= 0}
                onClick={() => setSelectedPageIdx((prev) => Math.max(0, prev - 1))}
              >
                Prev
              </Button>
              <Typography variant="caption" color="text.secondary">
                Page {activePage?.page_number ?? effectivePageIdx + 1} of {pages.length}
              </Typography>
              <Button
                size="small"
                variant="outlined"
                endIcon={<NavigateNextIcon />}
                disabled={effectivePageIdx >= pages.length - 1}
                onClick={() => setSelectedPageIdx((prev) => Math.min(pages.length - 1, prev + 1))}
              >
                Next
              </Button>
            </Stack>
          </Box>

          <Box component="section" aria-label="Extracted page text">
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                mb: 1,
              }}
            >
              <Typography variant="subtitle1">
                Extracted Text (Page {activePage?.page_number ?? effectivePageIdx + 1})
              </Typography>
              <Typography variant="caption" color="text.secondary" className="mono-value">
                {String(activePage?.raw_text || '').length.toLocaleString()} chars
              </Typography>
            </Box>
            <Paper
              component="pre"
              variant="outlined"
              sx={{
                p: 2,
                m: 0,
                overflowX: 'auto',
                overflowY: 'auto',
                maxHeight: 460,
                bgcolor: 'action.hover',
                fontFamily:
                  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
                fontSize: '0.8125rem',
                lineHeight: 1.55,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {activePage?.raw_text ? activePage.raw_text : '(No text extracted on this page)'}
            </Paper>
          </Box>

          <Divider />

          <Box component="section" aria-label="Detected tables">
            <Typography variant="subtitle1" sx={{ mb: 1.25 }}>
              Detected Tables ({activeTables.length})
            </Typography>
            {activeTables.length === 0 ? (
              <Paper variant="outlined" sx={{ p: 2 }}>
                <Typography variant="body2" color="text.secondary">
                  No tables detected on this page.
                </Typography>
              </Paper>
            ) : (
              <Stack spacing={2}>
                {activeTables.map((table, tableIdx) => {
                  const rows = Array.isArray(table) ? table : [];
                  if (rows.length === 0) {
                    return null;
                  }
                  const headerRow = Array.isArray(rows[0]) ? rows[0] : [];
                  const bodyRows = rows.slice(1);
                  return (
                    <Box key={tableIdx}>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ fontWeight: 700, mb: 0.75, display: 'block' }}
                      >
                        Table {tableIdx + 1} · {rows.length} row{rows.length === 1 ? '' : 's'}
                      </Typography>
                      <ResponsiveTableBox>
                        <Table size="small">
                          {headerRow.length > 0 ? (
                            <TableHead>
                              <TableRow>
                                {headerRow.map((cell, cellIdx) => (
                                  <TableCell key={cellIdx}>
                                    {cell !== null && cell !== undefined ? String(cell) : ''}
                                  </TableCell>
                                ))}
                              </TableRow>
                            </TableHead>
                          ) : null}
                          <TableBody>
                            {bodyRows.map((row, rowIdx) => {
                              const cells = Array.isArray(row) ? row : [row];
                              return (
                                <TableRow key={rowIdx} hover>
                                  {cells.map((cell, cellIdx) => (
                                    <TableCell key={cellIdx}>
                                      {cell !== null && cell !== undefined ? String(cell) : ''}
                                    </TableCell>
                                  ))}
                                </TableRow>
                              );
                            })}
                          </TableBody>
                        </Table>
                      </ResponsiveTableBox>
                    </Box>
                  );
                })}
              </Stack>
            )}
          </Box>
        </Stack>
      )}

      <ImportVestingPdfModal
        open={importRsuModalOpen}
        onClose={() => setImportRsuModalOpen(false)}
        initialDocumentId={importRsuModalOpen ? doc.id : null}
        onImported={async (res) => {
          setImportRsuModalOpen(false);
          setParseNotice({
            type: 'success',
            text: `Imported ${res.imported_vests_count} projected RSU vest${res.imported_vests_count === 1 ? '' : 's'} across ${res.imported_grants_count} grant${res.imported_grants_count === 1 ? '' : 's'} (${res.total_unvested_shares} shares).`,
          });
          if (onParsed) {
            await onParsed();
          }
        }}
      />
    </Paper>
  );
}
