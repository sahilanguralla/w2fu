import CheckCircleOutlinedIcon from '@mui/icons-material/CheckCircleOutlined';
import CloseIcon from '@mui/icons-material/Close';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import { type ChipProps } from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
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
  AccountRecord,
  LineItemAuditRecord,
  LineItemProvenanceResponse,
  LineItemRecord,
  OwnerRole,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  confirmLineItem,
  getErrorMessage,
  getLineItemProvenance,
  overrideLineItem,
  saveLabelMapping,
} from '../../api/client';
import { ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import {
  formatCurrency,
  formatDollarsInput,
  formatTimestamp,
  getConfidenceBadge,
  getReconciliationBadge,
  parseDollarsToCents,
} from '../../shared/formatters';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const LINE_ITEM_CATEGORIES = [
  'wage_regular',
  'wage_imputed',
  'employer_benefit_nontaxable',
  'pretax_401k',
  'pretax_hsa',
  'pretax_sec125',
  'pretax_commuter',
  'taxable_wages_fed',
  'taxable_wages_ca',
  'taxable_wages_ny',
  'taxable_wages_medicare',
  'taxable_wages_oasdi',
  'withholding_fed',
  'withholding_fed_extra',
  'withholding_ca',
  'withholding_ny',
  'withholding_oasdi',
  'withholding_medicare',
  'withholding_casdi',
  'rsu_income',
  'rsu_withholding_total',
  'interest_taxable',
  'interest_us_treasury',
  'dividend_ordinary',
  'dividend_qualified',
  'cap_gain_short_term',
  'cap_gain_long_term',
  'foreign_tax_paid',
  'other_income_misc',
];

type LineItemWithOptionalQuote = LineItemRecord & {
  source_quote?: string | null;
};

type AccountWithOptionalName = AccountRecord & {
  account_name?: string | null;
};

type AuditEntry = LineItemAuditRecord & {
  field_name?: string;
  old_value?: unknown;
  new_value?: unknown;
  changed_at?: string;
  changed_by?: string;
};

type ProvenanceData = Omit<LineItemProvenanceResponse, 'line_item' | 'account' | 'audit_trail'> & {
  line_item: LineItemWithOptionalQuote;
  account: AccountWithOptionalName | null;
  audit_trail: AuditEntry[];
};

interface AuditDiff {
  field: string;
  oldValue: string;
  newValue: string;
}

function mapBadgeClassToColor(className: string): ChipProps['color'] {
  if (className.includes('badge-extracted')) return 'success';
  if (className.includes('badge-scanned') || className.includes('badge-warning')) return 'warning';
  if (className.includes('badge-encrypted') || className.includes('badge-error')) return 'error';
  if (className.includes('badge-info')) return 'info';
  if (className.includes('badge-year')) return 'primary';
  return 'default';
}

function formatOwner(owner: OwnerRole | string | null | undefined): string {
  if (!owner) {
    return 'Unknown';
  }
  return OWNER_LABELS[owner] || owner;
}

function formatAuditFieldValue(fieldName: string, value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (fieldName === 'amount_cents' && typeof value === 'number') {
    return formatCurrency(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  return String(value);
}

function extractAuditChanges(entry: AuditEntry): AuditDiff[] {
  if (entry.field_name) {
    return [
      {
        field: entry.field_name,
        oldValue: formatAuditFieldValue(entry.field_name, entry.old_value),
        newValue: formatAuditFieldValue(entry.field_name, entry.new_value),
      },
    ];
  }
  const before =
    entry.before_json && typeof entry.before_json === 'object' ? entry.before_json : {};
  const after = entry.after_json && typeof entry.after_json === 'object' ? entry.after_json : {};
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  const diffs: AuditDiff[] = [];
  for (const key of keys) {
    if (before[key] !== after[key]) {
      diffs.push({
        field: key,
        oldValue: formatAuditFieldValue(key, before[key]),
        newValue: formatAuditFieldValue(key, after[key]),
      });
    }
  }
  return diffs;
}

export interface ProvenanceDrawerProps {
  itemId: number | null;
  revealPii: boolean;
  onClose: () => void;
  onJumpToPdfPage?: (docId: string, pageNum: number) => void;
  onItemUpdated?: (item: LineItemRecord) => void | Promise<void>;
}

export default function ProvenanceDrawer({
  itemId,
  revealPii,
  onClose,
  onJumpToPdfPage,
  onItemUpdated,
}: ProvenanceDrawerProps) {
  const [provenance, setProvenance] = useState<ProvenanceData | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionSuccess, setActionSuccess] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [amountInput, setAmountInput] = useState('0.00');
  const [category, setCategory] = useState('other_income_misc');
  const [taxableFed, setTaxableFed] = useState(true);
  const [taxableCa, setTaxableCa] = useState(true);
  const [taxableNy, setTaxableNy] = useState(false);
  const [taxableFica, setTaxableFica] = useState(false);
  const [excludeItem, setExcludeItem] = useState(false);
  const [reason, setReason] = useState('');
  const [saveMapping, setSaveMapping] = useState(false);
  const [mappingInstitution, setMappingInstitution] = useState('');
  const [overrideExpanded, setOverrideExpanded] = useState(false);

  const reqIdRef = useRef(0);
  const hasItem = itemId !== null && itemId !== undefined;
  const busy = confirming || submitting;

  const [prevHasItem, setPrevHasItem] = useState(hasItem);
  if (hasItem !== prevHasItem) {
    setPrevHasItem(hasItem);
    if (!hasItem) {
      setProvenance(null);
      setLoadError('');
      setActionError('');
      setActionSuccess('');
    }
  }

  const syncFormFromProvenance = useCallback((data: ProvenanceData) => {
    const item = data?.line_item;
    if (!item) {
      return;
    }
    setAmountInput(formatDollarsInput(item.amount_cents));
    setCategory(item.category || 'other_income_misc');
    setTaxableFed(Boolean(item.taxable_fed));
    setTaxableCa(Boolean(item.taxable_ca));
    setTaxableNy(Boolean(item.taxable_ny));
    setTaxableFica(Boolean(item.taxable_fica));
    setExcludeItem(
      item.confidence_status === 'excluded' || item.reconciliation_status === 'excluded_user',
    );
    setReason('');
    setSaveMapping(false);
    setMappingInstitution(data?.document?.institution || data?.account?.institution || '');
    setOverrideExpanded(item.confidence_status === 'needs_confirmation');
  }, []);

  const fetchProvenance = useCallback(
    async ({ resetMessages = false }: { resetMessages?: boolean } = {}) => {
      if (itemId === null || itemId === undefined) {
        return;
      }
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setLoadError('');
      if (resetMessages) {
        setActionError('');
        setActionSuccess('');
      }
      try {
        const data = await getLineItemProvenance(itemId, { reveal: Boolean(revealPii) });
        if (reqId !== reqIdRef.current) {
          return;
        }
        setProvenance(data);
        syncFormFromProvenance(data);
      } catch (err: unknown) {
        if (reqId !== reqIdRef.current) {
          return;
        }
        setLoadError(getErrorMessage(err, 'Failed to load line item provenance.'));
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [itemId, revealPii, syncFormFromProvenance],
  );

  useEffect(() => {
    if (!hasItem) {
      reqIdRef.current += 1;
      return;
    }
    void Promise.resolve().then(() => {
      void fetchProvenance({ resetMessages: true });
    });
  }, [hasItem, fetchProvenance]);

  const categoryOptions = useMemo(() => {
    const currentCat = provenance?.line_item?.category;
    if (currentCat && !LINE_ITEM_CATEGORIES.includes(currentCat)) {
      return [currentCat, ...LINE_ITEM_CATEGORIES];
    }
    return LINE_ITEM_CATEGORIES;
  }, [provenance?.line_item?.category]);

  if (!hasItem) {
    return null;
  }

  const lineItem = provenance?.line_item || null;
  const doc = provenance?.document || null;
  const account = provenance?.account || null;
  const auditTrail = Array.isArray(provenance?.audit_trail) ? provenance.audit_trail : [];

  const confBadge = lineItem ? getConfidenceBadge(lineItem.confidence_status) : null;
  const reconBadge = lineItem ? getReconciliationBadge(lineItem.reconciliation_status) : null;
  const sourceQuote = lineItem ? (lineItem.source_quote ?? lineItem.raw_line ?? '') : '';

  async function handleConfirm() {
    if (!lineItem || busy || itemId === null) {
      return;
    }
    setConfirming(true);
    setActionError('');
    setActionSuccess('');
    try {
      const result = await confirmLineItem(itemId);
      await fetchProvenance({ resetMessages: false });
      setActionSuccess('Extracted value confirmed.');
      if (typeof onItemUpdated === 'function' && result?.line_item) {
        await onItemUpdated(result.line_item);
      }
    } catch (err: unknown) {
      setActionError(getErrorMessage(err, 'Failed to confirm line item.'));
    } finally {
      setConfirming(false);
    }
  }

  async function handleOverrideSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!lineItem || busy || itemId === null) {
      return;
    }

    const trimmedAmount = String(amountInput ?? '')
      .replaceAll('$', '')
      .replaceAll(',', '')
      .trim();
    const numericAmount = Number(trimmedAmount);
    if (!trimmedAmount || Number.isNaN(numericAmount) || !Number.isFinite(numericAmount)) {
      setActionError('Please enter a valid dollar amount.');
      return;
    }

    const trimmedInstitution = mappingInstitution.trim();
    if (saveMapping && !trimmedInstitution) {
      setActionError('Institution name is required to save a persistent label mapping.');
      return;
    }

    const amountCents = parseDollarsToCents(trimmedAmount);
    const effectiveReason = reason.trim() || 'Manual override';

    setSubmitting(true);
    setActionError('');
    setActionSuccess('');
    try {
      const result = await overrideLineItem(itemId, {
        amount_cents: amountCents,
        category,
        taxable_fed: taxableFed,
        taxable_ca: taxableCa,
        taxable_ny: taxableNy,
        taxable_fica: taxableFica,
        exclude: excludeItem,
        reason: effectiveReason,
      });

      if (saveMapping) {
        await saveLabelMapping({
          institution: trimmedInstitution,
          raw_label: lineItem.label || '',
          mapped_category: category,
          taxable_fed: taxableFed,
          taxable_ca: taxableCa,
          taxable_ny: taxableNy,
          taxable_fica: taxableFica,
          explanation: effectiveReason,
        });
      }

      await fetchProvenance({ resetMessages: false });
      setActionSuccess(
        saveMapping
          ? 'Override applied and persistent label mapping saved.'
          : 'Line item override saved.',
      );
      if (typeof onItemUpdated === 'function' && result?.line_item) {
        await onItemUpdated(result.line_item);
      }
    } catch (err: unknown) {
      setActionError(getErrorMessage(err, 'Failed to save override.'));
    } finally {
      setSubmitting(false);
    }
  }

  function handleJumpToPdf() {
    if (typeof onJumpToPdfPage === 'function' && doc?.id) {
      onJumpToPdfPage(doc.id, lineItem?.page_number || 1);
    }
  }

  return (
    <Drawer
      anchor="right"
      open={hasItem}
      onClose={() => {
        if (!busy) {
          onClose();
        }
      }}
      slotProps={{
        paper: {
          role: 'dialog',
          'aria-modal': true,
          'aria-labelledby': 'provenance-drawer-title',
          sx: {
            width: { xs: '100vw', sm: 520 },
            maxWidth: '100vw',
            display: 'flex',
            flexDirection: 'column',
          },
        },
      }}
    >
      <Box
        sx={{
          px: 2.5,
          py: 2,
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 2,
        }}
      >
        <Box sx={{ minWidth: 0 }}>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 700 }}
          >
            Line Item Provenance
          </Typography>
          <Typography
            id="provenance-drawer-title"
            variant="h6"
            sx={{ mt: 0.25, wordBreak: 'break-word' }}
          >
            {lineItem ? lineItem.label : `Line Item #${itemId}`}
          </Typography>
        </Box>
        <IconButton
          size="small"
          onClick={onClose}
          disabled={busy}
          aria-label="Close provenance drawer"
        >
          <CloseIcon />
        </IconButton>
      </Box>

      <Divider />

      <Box
        sx={{
          p: 2.5,
          overflowY: 'auto',
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          gap: 2.5,
        }}
      >
        {loadError ? (
          <Alert severity="error" role="alert">
            {loadError}
          </Alert>
        ) : null}

        {actionError ? (
          <Alert severity="error" role="alert">
            {actionError}
          </Alert>
        ) : null}

        {actionSuccess ? (
          <Alert severity="success" role="status">
            {actionSuccess}
          </Alert>
        ) : null}

        {loading && !lineItem ? (
          <Box sx={{ p: 4, textAlign: 'center' }}>
            <CircularProgress size={28} sx={{ mb: 1.5 }} />
            <Typography variant="subtitle1">Loading provenance...</Typography>
          </Box>
        ) : null}

        {lineItem ? (
          <>
            <Box component="section" aria-label="Line item summary">
              <Typography variant="h4" className="mono-value" sx={{ fontWeight: 700 }}>
                {formatCurrency(lineItem.amount_cents)}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                {lineItem.label} ·{' '}
                <Box component="span" className="mono-value">
                  {lineItem.category}
                </Box>{' '}
                · {formatOwner(lineItem.owner)} · {lineItem.amount_scope || 'period'}
              </Typography>

              <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 1.25, flexWrap: 'wrap' }}>
                {confBadge ? (
                  <StatusChip
                    label={confBadge.label}
                    color={mapBadgeClassToColor(confBadge.className)}
                  />
                ) : null}
                {reconBadge ? (
                  <StatusChip
                    label={reconBadge.label}
                    color={mapBadgeClassToColor(reconBadge.className)}
                  />
                ) : null}
                <StatusChip label={`Tier: ${lineItem.parser_tier || 'tier1'}`} />
              </Stack>

              {lineItem.confidence_status === 'needs_confirmation' ? (
                <Alert
                  severity="warning"
                  sx={{ mt: 1.5 }}
                  action={
                    <Button
                      size="small"
                      variant="contained"
                      startIcon={<CheckCircleOutlinedIcon />}
                      onClick={handleConfirm}
                      disabled={busy}
                    >
                      {confirming ? 'Confirming...' : 'Confirm'}
                    </Button>
                  }
                >
                  This value requires confirmation before full confidence is granted.
                </Alert>
              ) : null}
            </Box>

            <Divider />

            <Stack component="section" spacing={1.75} aria-labelledby="prov-section-evidence">
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 1,
                }}
              >
                <Typography id="prov-section-evidence" variant="subtitle1">
                  Source Evidence
                </Typography>
                {doc?.id && typeof onJumpToPdfPage === 'function' ? (
                  <Button
                    size="small"
                    variant="outlined"
                    endIcon={<OpenInNewIcon fontSize="small" />}
                    onClick={handleJumpToPdf}
                  >
                    Open PDF (p.{lineItem.page_number || 1})
                  </Button>
                ) : null}
              </Box>

              <Box>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ fontWeight: 700, display: 'block', mb: 0.5 }}
                >
                  Verbatim Source Quote {provenance?.masked ? '(PII Masked)' : '(Unmasked)'}
                </Typography>
                <Paper
                  component="pre"
                  variant="outlined"
                  sx={{
                    p: 1.5,
                    m: 0,
                    bgcolor: 'action.hover',
                    fontFamily:
                      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
                    fontSize: '0.8125rem',
                    lineHeight: 1.5,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    overflowX: 'auto',
                  }}
                >
                  {sourceQuote || 'No verbatim source quote recorded for this line item.'}
                </Paper>
              </Box>

              {lineItem.explanation ? <Alert severity="info">{lineItem.explanation}</Alert> : null}

              {lineItem.reconciliation_note ? (
                <Alert severity="warning">
                  Reconciliation note: {lineItem.reconciliation_note}
                </Alert>
              ) : null}

              <Box>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ fontWeight: 700, display: 'block', mb: 0.75 }}
                >
                  Jurisdiction Taxability
                </Typography>
                <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
                  <StatusChip
                    label={`Fed: ${lineItem.taxable_fed ? 'Taxable' : 'Non-taxable'}`}
                    color={lineItem.taxable_fed ? 'success' : 'default'}
                  />
                  <StatusChip
                    label={`CA: ${lineItem.taxable_ca ? 'Taxable' : 'Non-taxable'}`}
                    color={lineItem.taxable_ca ? 'success' : 'default'}
                  />
                  <StatusChip
                    label={`NY: ${lineItem.taxable_ny ? 'Taxable' : 'Non-taxable'}`}
                    color={lineItem.taxable_ny ? 'success' : 'default'}
                  />
                  <StatusChip
                    label={`FICA: ${lineItem.taxable_fica ? 'Taxable' : 'Non-taxable'}`}
                    color={lineItem.taxable_fica ? 'success' : 'default'}
                  />
                </Stack>
              </Box>

              {doc ? (
                <Box
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' },
                    gap: 1.25,
                  }}
                >
                  <Card>
                    <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                        SOURCE DOCUMENT
                      </Typography>
                      <Typography variant="body2" sx={{ mt: 0.25, wordBreak: 'break-word' }}>
                        {doc.original_filename}
                      </Typography>
                    </CardContent>
                  </Card>
                  <Card>
                    <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                        INSTITUTION
                      </Typography>
                      <Typography variant="body2" sx={{ mt: 0.25 }}>
                        {doc.institution || '—'}
                      </Typography>
                    </CardContent>
                  </Card>
                  <Card>
                    <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                        TAX YEAR / PAGE
                      </Typography>
                      <Typography variant="body2" sx={{ mt: 0.25 }}>
                        {doc.tax_year !== null && doc.tax_year !== undefined ? doc.tax_year : '—'} ·{' '}
                        {lineItem.page_number ? `Page ${lineItem.page_number}` : 'N/A'}
                      </Typography>
                    </CardContent>
                  </Card>
                </Box>
              ) : null}

              {account ? (
                <Box>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ fontWeight: 700, display: 'block', mb: 0.75 }}
                  >
                    Linked Account
                  </Typography>
                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' },
                      gap: 1.25,
                    }}
                  >
                    <Card>
                      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ fontWeight: 700 }}
                        >
                          ACCOUNT
                        </Typography>
                        <Typography variant="body2" sx={{ mt: 0.25 }}>
                          {account.account_name || account.account_label || '—'}
                          {account.account_last4 ? ` (····${account.account_last4})` : ''}
                        </Typography>
                      </CardContent>
                    </Card>
                    <Card>
                      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ fontWeight: 700 }}
                        >
                          TAX WRAPPER
                        </Typography>
                        <Typography variant="body2" sx={{ mt: 0.25 }}>
                          {account.tax_wrapper || '—'}
                        </Typography>
                      </CardContent>
                    </Card>
                    <Card>
                      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ fontWeight: 700 }}
                        >
                          ACCOUNT OWNER
                        </Typography>
                        <Typography variant="body2" sx={{ mt: 0.25 }}>
                          {formatOwner(account.owner)}
                        </Typography>
                      </CardContent>
                    </Card>
                  </Box>
                </Box>
              ) : null}
            </Stack>

            <Accordion
              variant="outlined"
              disableGutters
              expanded={overrideExpanded}
              onChange={(_event, expanded) => setOverrideExpanded(expanded)}
              sx={{ '&:before': { display: 'none' } }}
            >
              <AccordionSummary expandIcon={<ExpandMoreIcon />} id="prov-section-override">
                <Typography variant="subtitle2">Adjust Amount, Category, or Taxability</Typography>
              </AccordionSummary>
              <AccordionDetails>
                <Box
                  component="form"
                  onSubmit={handleOverrideSubmit}
                  noValidate
                  sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                >
                  <Box
                    sx={{
                      display: 'grid',
                      gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
                      gap: 1.5,
                    }}
                  >
                    <TextField
                      id="override-amount-dollars"
                      label="Amount ($)"
                      type="text"
                      fullWidth
                      required
                      value={amountInput}
                      onChange={(e) => setAmountInput(e.target.value)}
                      disabled={busy}
                      slotProps={{
                        htmlInput: { inputMode: 'decimal' },
                      }}
                    />

                    <FormControl fullWidth>
                      <InputLabel id="override-category-label">Category</InputLabel>
                      <Select
                        labelId="override-category-label"
                        id="override-category-select"
                        label="Category"
                        value={category}
                        onChange={(e) => setCategory(String(e.target.value))}
                        disabled={busy}
                      >
                        {categoryOptions.map((cat) => (
                          <MenuItem key={cat} value={cat}>
                            {cat}
                          </MenuItem>
                        ))}
                      </Select>
                    </FormControl>
                  </Box>

                  <Box>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ fontWeight: 700, display: 'block', mb: 0.5 }}
                    >
                      Jurisdiction Flags &amp; Exclusion
                    </Typography>
                    <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                      <FormControlLabel
                        sx={{ m: 0 }}
                        control={
                          <Checkbox
                            size="small"
                            checked={taxableFed}
                            onChange={(e) => setTaxableFed(e.target.checked)}
                            disabled={busy}
                          />
                        }
                        label={<Typography variant="body2">Federal</Typography>}
                      />
                      <FormControlLabel
                        sx={{ m: 0 }}
                        control={
                          <Checkbox
                            size="small"
                            checked={taxableCa}
                            onChange={(e) => setTaxableCa(e.target.checked)}
                            disabled={busy}
                          />
                        }
                        label={<Typography variant="body2">California</Typography>}
                      />
                      <FormControlLabel
                        sx={{ m: 0 }}
                        control={
                          <Checkbox
                            size="small"
                            checked={taxableNy}
                            onChange={(e) => setTaxableNy(e.target.checked)}
                            disabled={busy}
                          />
                        }
                        label={<Typography variant="body2">New York</Typography>}
                      />
                      <FormControlLabel
                        sx={{ m: 0 }}
                        control={
                          <Checkbox
                            size="small"
                            checked={taxableFica}
                            onChange={(e) => setTaxableFica(e.target.checked)}
                            disabled={busy}
                          />
                        }
                        label={<Typography variant="body2">FICA</Typography>}
                      />
                      <FormControlLabel
                        sx={{ m: 0 }}
                        control={
                          <Checkbox
                            size="small"
                            checked={excludeItem}
                            onChange={(e) => setExcludeItem(e.target.checked)}
                            disabled={busy}
                          />
                        }
                        label={<Typography variant="body2">Exclude from totals</Typography>}
                      />
                    </Stack>
                  </Box>

                  <TextField
                    id="override-reason-input"
                    label="Reason"
                    type="text"
                    fullWidth
                    placeholder="Explain why this value or category was adjusted"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    disabled={busy}
                  />

                  <Box>
                    <FormControlLabel
                      sx={{ m: 0 }}
                      control={
                        <Checkbox
                          size="small"
                          checked={saveMapping}
                          onChange={(e) => setSaveMapping(e.target.checked)}
                          disabled={busy}
                        />
                      }
                      label={
                        <Typography variant="body2">
                          Also save persistent label mapping for this institution
                        </Typography>
                      }
                    />
                    {saveMapping && !(doc?.institution || account?.institution) ? (
                      <TextField
                        sx={{ mt: 1 }}
                        fullWidth
                        placeholder="Institution name (e.g., Employer, Fidelity)"
                        value={mappingInstitution}
                        onChange={(e) => setMappingInstitution(e.target.value)}
                        disabled={busy}
                        slotProps={{
                          htmlInput: { 'aria-label': 'Institution for persistent label mapping' },
                        }}
                      />
                    ) : null}
                  </Box>

                  <Stack
                    direction="row"
                    spacing={1}
                    useFlexGap
                    sx={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}
                  >
                    {lineItem.confidence_status === 'needs_confirmation' ? (
                      <Button
                        variant="outlined"
                        color="success"
                        startIcon={<CheckCircleOutlinedIcon />}
                        onClick={handleConfirm}
                        disabled={busy}
                      >
                        {confirming ? 'Confirming...' : 'Confirm'}
                      </Button>
                    ) : null}
                    {doc?.id && typeof onJumpToPdfPage === 'function' ? (
                      <Button
                        variant="outlined"
                        startIcon={<OpenInNewIcon />}
                        onClick={handleJumpToPdf}
                        disabled={busy}
                      >
                        Open PDF
                      </Button>
                    ) : null}
                    <Button
                      type="submit"
                      variant="contained"
                      startIcon={<SaveOutlinedIcon />}
                      disabled={busy}
                    >
                      {submitting ? 'Saving Override...' : 'Save Override'}
                    </Button>
                  </Stack>
                </Box>
              </AccordionDetails>
            </Accordion>

            <Box component="section" aria-labelledby="prov-section-audit">
              <Typography id="prov-section-audit" variant="subtitle1" sx={{ mb: 1.25 }}>
                Override Audit Trail
              </Typography>

              {auditTrail.length === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  No manual overrides or confirmations recorded yet.
                </Typography>
              ) : (
                <ResponsiveTableBox>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>When</TableCell>
                        <TableCell>By</TableCell>
                        <TableCell>Changes</TableCell>
                        <TableCell>Reason</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {auditTrail.map((entry, idx) => {
                        const timestamp = entry.changed_at || entry.created_at;
                        const actor =
                          entry.changed_by ||
                          entry.username ||
                          (entry.user_id ? `User #${entry.user_id}` : 'System');
                        const changes = extractAuditChanges(entry);
                        return (
                          <TableRow key={entry.id ?? idx} hover>
                            <TableCell>{formatTimestamp(timestamp)}</TableCell>
                            <TableCell>{actor}</TableCell>
                            <TableCell>
                              {changes.length > 0 ? (
                                <Stack spacing={0.25}>
                                  {changes.map((c) => (
                                    <Typography key={c.field} variant="caption">
                                      <Box component="span" className="mono-value">
                                        {c.field}
                                      </Box>
                                      : {c.oldValue} &rarr; {c.newValue}
                                    </Typography>
                                  ))}
                                </Stack>
                              ) : (
                                <StatusChip label={entry.action || 'updated'} />
                              )}
                            </TableCell>
                            <TableCell>{entry.reason || '—'}</TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </ResponsiveTableBox>
              )}
            </Box>
          </>
        ) : null}
      </Box>
    </Drawer>
  );
}
