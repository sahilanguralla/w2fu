import CheckCircleOutlinedIcon from '@mui/icons-material/CheckCircleOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import PictureAsPdfIcon from '@mui/icons-material/PictureAsPdf';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip, { type ChipProps } from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import LinearProgress from '@mui/material/LinearProgress';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import type {
  AmountScope,
  OwnerRole,
  TaxWaterfallResponse,
  WaterfallLineItem,
  WaterfallStage,
} from '@w2fu/shared';
import React, { useMemo, useState } from 'react';
import { confirmLineItem, getErrorMessage } from '../../api/client';
import {
  ResponsiveTableBox,
  SectionHeader,
  StatusChip,
} from '../../shared/components/UiPrimitives';
import {
  formatCurrency,
  getConfidenceBadge,
  getReconciliationBadge,
} from '../../shared/formatters';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const SCOPE_LABELS: Record<string, string> = {
  ytd: 'YTD',
  period: 'Period',
  informational: 'Informational',
};

function formatOwner(owner: OwnerRole | string | null | undefined): string {
  if (!owner) {
    return 'Joint';
  }
  return OWNER_LABELS[owner] || owner;
}

function formatScope(scope: AmountScope | string | null | undefined): string {
  if (!scope) {
    return '';
  }
  return SCOPE_LABELS[scope] || scope;
}

function getJurisdictionPills(item: WaterfallLineItem): string[] {
  const pills: string[] = [];
  if (item.taxable_fed) {
    pills.push('Fed');
  }
  if (item.taxable_ca) {
    pills.push('CA');
  }
  if (item.taxable_ny) {
    pills.push('NY');
  }
  if (item.taxable_fica) {
    pills.push('FICA');
  }
  return pills;
}

function mapBadgeClassToChipColor(className: string): ChipProps['color'] {
  if (className.includes('badge-extracted')) {
    return 'success';
  }
  if (className.includes('badge-scanned') || className.includes('badge-warning')) {
    return 'warning';
  }
  if (className.includes('badge-error')) {
    return 'error';
  }
  if (className.includes('badge-info') || className.includes('badge-encrypted')) {
    return 'info';
  }
  return 'default';
}

export type WaterfallFilterMode = 'all' | 'active' | 'needs_review';

export interface WaterfallSectionProps {
  waterfall: TaxWaterfallResponse | null;
  loading: boolean;
  filterMode?: WaterfallFilterMode;
  onFilterModeChange?: (mode: WaterfallFilterMode) => void;
  onInspectItem?: (itemId: number) => void;
  onOpenDocument?: (docId: string, pageNumber: number | null) => void;
  onItemConfirmed?: () => void | Promise<void>;
}

export default function WaterfallSection({
  waterfall,
  loading,
  filterMode,
  onFilterModeChange,
  onInspectItem,
  onOpenDocument,
  onItemConfirmed,
}: WaterfallSectionProps) {
  const [stageOverrides, setStageOverrides] = useState<Record<string, boolean>>({});
  const [internalFilter, setInternalFilter] = useState<WaterfallFilterMode>('all');
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [confirmError, setConfirmError] = useState('');

  const activeFilter: WaterfallFilterMode = filterMode ?? internalFilter;
  function updateFilter(next: WaterfallFilterMode) {
    setInternalFilter(next);
    onFilterModeChange?.(next);
  }

  const stages = useMemo(
    () => (Array.isArray(waterfall?.stages) ? waterfall.stages : []),
    [waterfall],
  );

  const totalItemsCount = useMemo(
    () => stages.reduce((sum, st) => sum + (Array.isArray(st.items) ? st.items.length : 0), 0),
    [stages],
  );

  const totalActiveCount = useMemo(
    () =>
      stages.reduce(
        (sum, st) =>
          sum +
          (Array.isArray(st.items)
            ? st.items.filter((it) => it?.reconciliation_status === 'active').length
            : 0),
        0,
      ),
    [stages],
  );

  const totalNeedsReviewCount = useMemo(
    () =>
      stages.reduce(
        (sum, st) =>
          sum +
          (Array.isArray(st.items)
            ? st.items.filter((it) => it?.confidence_status === 'needs_confirmation').length
            : 0),
        0,
      ),
    [stages],
  );

  const visibleStages = useMemo(() => {
    if (activeFilter === 'all') {
      return stages;
    }
    if (activeFilter === 'active') {
      return stages
        .map((st) => ({
          ...st,
          items: (Array.isArray(st.items) ? st.items : []).filter(
            (it) => it?.reconciliation_status === 'active',
          ),
        }))
        .filter((st) => st.items.length > 0);
    }
    return stages
      .map((st) => ({
        ...st,
        items: (Array.isArray(st.items) ? st.items : []).filter(
          (it) => it?.confidence_status === 'needs_confirmation',
        ),
      }))
      .filter((st) => st.items.length > 0);
  }, [stages, activeFilter]);

  const maxStageTotalCents = useMemo(() => {
    let maxVal = 1;
    for (const st of visibleStages) {
      const absVal = Math.abs(Number(st?.active_total_cents || 0));
      if (absVal > maxVal) {
        maxVal = absVal;
      }
    }
    return maxVal;
  }, [visibleStages]);

  function isStageExpanded(stage: WaterfallStage): boolean {
    if (activeFilter === 'needs_review') {
      return true;
    }
    if (Object.hasOwn(stageOverrides, stage.stage_key)) {
      return Boolean(stageOverrides[stage.stage_key]);
    }
    const items = Array.isArray(stage.items) ? stage.items : [];
    return items.some((it) => it?.confidence_status === 'needs_confirmation');
  }

  function toggleStage(stage: WaterfallStage) {
    const currentlyExpanded = isStageExpanded(stage);
    setStageOverrides((prev) => ({
      ...prev,
      [stage.stage_key]: !currentlyExpanded,
    }));
  }

  function setAllExpanded(expanded: boolean) {
    const next: Record<string, boolean> = {};
    for (const st of stages) {
      next[st.stage_key] = expanded;
    }
    setStageOverrides(next);
  }

  async function handleInlineConfirm(itemId: number) {
    setConfirmingId(itemId);
    setConfirmError('');
    try {
      await confirmLineItem(itemId);
      await onItemConfirmed?.();
    } catch (err: unknown) {
      setConfirmError(getErrorMessage(err, 'Failed to confirm line item.'));
    } finally {
      setConfirmingId(null);
    }
  }

  return (
    <Card component="section" aria-label="Income and tax waterfall">
      <CardContent sx={{ p: { xs: 2, sm: 2.5 } }}>
        <Stack spacing={2.5}>
          <SectionHeader
            kicker="Reconciliation Waterfall"
            title="Line-Item Derivation & Provenance"
            action={
              <>
                {loading ? <Chip label="Refreshing..." size="small" variant="outlined" /> : null}
                {stages.length > 0 ? (
                  <>
                    <ToggleButtonGroup
                      exclusive
                      size="small"
                      value={activeFilter}
                      onChange={(_event, nextValue: WaterfallFilterMode | null) => {
                        if (nextValue) {
                          updateFilter(nextValue);
                        }
                      }}
                      aria-label="Waterfall item filter"
                      sx={{ maxWidth: '100%', overflowX: 'auto' }}
                    >
                      <ToggleButton value="all" data-testid="wf-filter-all">
                        All ({totalItemsCount})
                      </ToggleButton>
                      <ToggleButton value="active" data-testid="wf-filter-active">
                        Active ({totalActiveCount})
                      </ToggleButton>
                      <ToggleButton value="needs_review" data-testid="wf-filter-needs-review">
                        Needs Review ({totalNeedsReviewCount})
                      </ToggleButton>
                    </ToggleButtonGroup>

                    {activeFilter !== 'needs_review' ? (
                      <Stack direction="row" spacing={1}>
                        <Button
                          type="button"
                          variant="outlined"
                          size="small"
                          onClick={() => setAllExpanded(true)}
                        >
                          Expand All
                        </Button>
                        <Button
                          type="button"
                          variant="text"
                          size="small"
                          onClick={() => setAllExpanded(false)}
                        >
                          Collapse All
                        </Button>
                      </Stack>
                    ) : null}
                  </>
                ) : null}
              </>
            }
          />

          {confirmError ? (
            <Alert severity="error" role="alert" onClose={() => setConfirmError('')}>
              {confirmError}
            </Alert>
          ) : null}

          {loading && stages.length === 0 ? (
            <Box sx={{ py: 5, textAlign: 'center' }}>
              <CircularProgress size={28} sx={{ mb: 1.5 }} />
              <Typography variant="subtitle1">Loading waterfall stages...</Typography>
            </Box>
          ) : stages.length === 0 ? (
            <Box sx={{ py: 5, textAlign: 'center' }}>
              <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>
                No parsed line items for this tax year
              </Typography>
              <Typography variant="body2" color="text.secondary">
                Parse synced or uploaded statements to populate the reconciliation waterfall.
              </Typography>
            </Box>
          ) : visibleStages.length === 0 ? (
            <Box sx={{ py: 5, textAlign: 'center' }}>
              <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>
                {activeFilter === 'needs_review'
                  ? 'All line items confirmed'
                  : 'No active line items match this filter'}
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                {activeFilter === 'needs_review'
                  ? 'No items currently require confirmation for this tax year.'
                  : 'Switch back to All to inspect superseded or excluded items.'}
              </Typography>
              <Button
                type="button"
                variant="outlined"
                size="small"
                onClick={() => updateFilter('all')}
              >
                Show All Items ({totalItemsCount})
              </Button>
            </Box>
          ) : (
            <Stack spacing={1.5}>
              {visibleStages.map((stage) => {
                const items = Array.isArray(stage.items) ? stage.items : [];
                const expanded = isStageExpanded(stage);
                const activeCents = Math.abs(Number(stage.active_total_cents || 0));
                const pctValue = Math.min(
                  100,
                  Math.max(
                    activeCents > 0 ? 4 : 0,
                    Math.round((activeCents / maxStageTotalCents) * 100),
                  ),
                );
                const needsReviewCount = items.filter(
                  (it) => it?.confidence_status === 'needs_confirmation',
                ).length;

                return (
                  <Accordion
                    key={stage.stage_key}
                    expanded={expanded}
                    onChange={() => toggleStage(stage)}
                    disableGutters
                    variant="outlined"
                    sx={{
                      borderRadius: 2,
                      overflow: 'hidden',
                      '&::before': { display: 'none' },
                    }}
                  >
                    <AccordionSummary
                      expandIcon={<ExpandMoreIcon />}
                      sx={{
                        px: 2,
                        py: 0.5,
                        '& .MuiAccordionSummary-content': {
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: 1.5,
                          mr: 1,
                        },
                      }}
                    >
                      <Stack
                        direction="row"
                        spacing={1}
                        useFlexGap
                        sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                      >
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                          {stage.title}
                        </Typography>
                        <Chip
                          label={`${items.length} item${items.length === 1 ? '' : 's'}`}
                          size="small"
                          variant="outlined"
                        />
                        {needsReviewCount > 0 ? (
                          <Chip
                            label={`${needsReviewCount} needs review`}
                            size="small"
                            color="warning"
                          />
                        ) : null}
                      </Stack>

                      <Stack
                        direction="row"
                        spacing={1.5}
                        sx={{
                          alignItems: 'center',
                          minWidth: { xs: '100%', sm: 240 },
                          justifyContent: 'flex-end',
                        }}
                      >
                        <Box sx={{ width: 96, display: { xs: 'none', sm: 'block' } }}>
                          <LinearProgress
                            variant="determinate"
                            value={pctValue}
                            aria-hidden="true"
                            sx={{ height: 6, borderRadius: 3 }}
                          />
                        </Box>
                        <Typography
                          variant="body2"
                          className="mono-value"
                          sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}
                        >
                          Active: {formatCurrency(stage.active_total_cents)}
                        </Typography>
                      </Stack>
                    </AccordionSummary>

                    <AccordionDetails sx={{ p: 0 }}>
                      {items.length === 0 ? (
                        <Box sx={{ p: 2.5 }}>
                          <Typography variant="body2" color="text.secondary">
                            No line items categorized under this stage.
                          </Typography>
                        </Box>
                      ) : (
                        <ResponsiveTableBox>
                          <Table size="small">
                            <TableHead>
                              <TableRow>
                                <TableCell>Line Item</TableCell>
                                <TableCell>Owner &amp; Taxability</TableCell>
                                <TableCell align="right">Amount</TableCell>
                                <TableCell>Source</TableCell>
                              </TableRow>
                            </TableHead>
                            <TableBody>
                              {items.map((item) => {
                                const isActive = item.reconciliation_status === 'active';
                                const needsConfirm =
                                  item.confidence_status === 'needs_confirmation';
                                const confBadge = getConfidenceBadge(item.confidence_status);
                                const reconBadge = getReconciliationBadge(
                                  item.reconciliation_status,
                                );
                                const jurPills = getJurisdictionPills(item);
                                const scopeLabel = formatScope(item.amount_scope);
                                const inspectLabel = item.page_number
                                  ? `Inspect p.${item.page_number}`
                                  : 'Inspect';

                                return (
                                  <TableRow
                                    key={item.id}
                                    hover
                                    sx={isActive ? undefined : { opacity: 0.65 }}
                                  >
                                    <TableCell sx={{ minWidth: 220 }}>
                                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                        {item.label || item.category}
                                      </Typography>
                                      <Typography
                                        variant="caption"
                                        color="text.secondary"
                                        className="mono-value"
                                        sx={{ display: 'block' }}
                                      >
                                        {item.category}
                                      </Typography>
                                      {item.reconciliation_note ? (
                                        <Typography
                                          variant="caption"
                                          color="warning.main"
                                          sx={{ display: 'block', mt: 0.25 }}
                                        >
                                          {item.reconciliation_note}
                                        </Typography>
                                      ) : null}
                                      {item.explanation ? (
                                        <Typography
                                          variant="caption"
                                          color="text.secondary"
                                          sx={{ display: 'block', mt: 0.25 }}
                                        >
                                          {item.explanation}
                                        </Typography>
                                      ) : null}
                                    </TableCell>

                                    <TableCell sx={{ minWidth: 200 }}>
                                      <Stack
                                        direction="row"
                                        spacing={0.5}
                                        useFlexGap
                                        sx={{ flexWrap: 'wrap' }}
                                      >
                                        <StatusChip
                                          label={formatOwner(item.owner)}
                                          color="primary"
                                          variant="outlined"
                                        />
                                        {scopeLabel ? (
                                          <StatusChip label={scopeLabel} variant="outlined" />
                                        ) : null}
                                        {jurPills.length > 0 ? (
                                          jurPills.map((jur) => (
                                            <StatusChip key={jur} label={jur} variant="outlined" />
                                          ))
                                        ) : (
                                          <StatusChip label="Excluded" variant="outlined" />
                                        )}
                                        <StatusChip
                                          label={confBadge.label}
                                          color={mapBadgeClassToChipColor(confBadge.className)}
                                        />
                                        {!isActive ? (
                                          <StatusChip
                                            label={reconBadge.label}
                                            color={mapBadgeClassToChipColor(reconBadge.className)}
                                          />
                                        ) : null}
                                      </Stack>
                                    </TableCell>

                                    <TableCell
                                      align="right"
                                      className="mono-value"
                                      sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}
                                    >
                                      {formatCurrency(item.amount_cents)}
                                    </TableCell>

                                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                                      <Stack
                                        direction="row"
                                        spacing={0.75}
                                        useFlexGap
                                        sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                                      >
                                        {needsConfirm ? (
                                          <Button
                                            type="button"
                                            data-testid={`inline-confirm-${item.id}`}
                                            variant="contained"
                                            size="small"
                                            startIcon={<CheckCircleOutlinedIcon fontSize="small" />}
                                            disabled={confirmingId === item.id}
                                            onClick={() => handleInlineConfirm(item.id)}
                                          >
                                            {confirmingId === item.id ? 'Confirming...' : 'Confirm'}
                                          </Button>
                                        ) : null}
                                        <Button
                                          type="button"
                                          variant="outlined"
                                          size="small"
                                          endIcon={<OpenInNewIcon fontSize="small" />}
                                          onClick={() => onInspectItem?.(item.id)}
                                        >
                                          {inspectLabel}
                                        </Button>
                                        {item.document_id ? (
                                          <Button
                                            type="button"
                                            variant="text"
                                            size="small"
                                            startIcon={<PictureAsPdfIcon fontSize="small" />}
                                            onClick={() =>
                                              onOpenDocument?.(item.document_id, item.page_number)
                                            }
                                            title={item.document_filename || 'Open PDF'}
                                          >
                                            PDF p.{item.page_number || 1}
                                          </Button>
                                        ) : null}
                                      </Stack>
                                    </TableCell>
                                  </TableRow>
                                );
                              })}
                            </TableBody>
                          </Table>
                        </ResponsiveTableBox>
                      )}
                    </AccordionDetails>
                  </Accordion>
                );
              })}
            </Stack>
          )}
        </Stack>
      </CardContent>
    </Card>
  );
}
