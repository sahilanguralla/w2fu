import ArchiveOutlinedIcon from '@mui/icons-material/ArchiveOutlined';
import CheckCircleOutlinedIcon from '@mui/icons-material/CheckCircleOutlined';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import DoNotDisturbOnOutlinedIcon from '@mui/icons-material/DoNotDisturbOnOutlined';
import RestoreFromTrashOutlinedIcon from '@mui/icons-material/RestoreFromTrashOutlined';
import UndoIcon from '@mui/icons-material/Undo';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type { DocumentRecord, DocumentSeriesGroup, SeriesTotals } from '@w2fu/shared';
import type { OwnerLabels } from '../../api/client';
import { KpiCard, ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import { formatBytes, formatCurrency, getConfidenceBadge } from '../../shared/formatters';
import {
  formatDocumentStatusBadge,
  formatSeriesDateSpan,
  formatSeriesTitle,
} from './document-list-helpers';

const DEFAULT_OWNER_LABELS: OwnerLabels = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const CADENCE_LABELS: Record<string, string> = {
  semi_monthly: 'Semi-monthly',
  biweekly: 'Biweekly',
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  none: 'Annual / Event-based',
};

function buildTotalsCards(totals: SeriesTotals): { key: string; label: string; value: string }[] {
  if (totals.is_non_taxable_wrapper) {
    const cards: { key: string; label: string; value: string }[] = [];
    if (totals.latest_balance_cents !== null) {
      cards.push({
        key: 'latest-balance',
        label: 'Latest Balance',
        value: formatCurrency(totals.latest_balance_cents),
      });
    }
    if (totals.period_activity_cents !== null) {
      cards.push({
        key: 'period-activity',
        label: totals.period_activity_label || 'Period Activity',
        value: formatCurrency(totals.period_activity_cents),
      });
    }
    return cards;
  }

  const cards: { key: string; label: string; value: string }[] = [];
  if (totals.gross_income_cents !== 0) {
    cards.push({
      key: 'gross-income',
      label: 'Wages / Income',
      value: formatCurrency(totals.gross_income_cents),
    });
  }
  if (totals.investment_income_cents !== 0) {
    cards.push({
      key: 'investment-income',
      label: 'Investment Income',
      value: formatCurrency(totals.investment_income_cents),
    });
  }
  if (totals.federal_withheld_cents !== 0) {
    cards.push({
      key: 'fed-withheld',
      label: 'Federal Withheld',
      value: formatCurrency(totals.federal_withheld_cents),
    });
  }
  if (totals.state_withheld_cents !== 0) {
    cards.push({
      key: 'state-withheld',
      label: 'State Withheld',
      value: formatCurrency(totals.state_withheld_cents),
    });
  }
  if (totals.payroll_tax_withheld_cents !== 0) {
    cards.push({
      key: 'payroll-withheld',
      label: 'FICA / SDI Withheld',
      value: formatCurrency(totals.payroll_tax_withheld_cents),
    });
  }
  return cards;
}

export interface DocumentGroupOverviewProps {
  group: DocumentSeriesGroup | null;
  ownerLabels?: OwnerLabels;
  mutatingDocId: string | null;
  mutatingPeriodKey: string | null;
  onSelectDoc: (docId: string) => void;
  onArchiveDoc: (doc: DocumentRecord) => void | Promise<void>;
  onRestoreDoc: (doc: DocumentRecord) => void | Promise<void>;
  onRequestDeleteDoc: (doc: DocumentRecord) => void;
  onIgnoreMissingPeriod: (
    seriesKey: string,
    taxYear: number,
    periodKey: string,
  ) => void | Promise<void>;
  onUnignoreMissingPeriod: (
    seriesKey: string,
    taxYear: number,
    periodKey: string,
  ) => void | Promise<void>;
  onOpenUpload?: () => void;
}

export default function DocumentGroupOverview({
  group,
  ownerLabels,
  mutatingDocId,
  mutatingPeriodKey,
  onSelectDoc,
  onArchiveDoc,
  onRestoreDoc,
  onRequestDeleteDoc,
  onIgnoreMissingPeriod,
  onUnignoreMissingPeriod,
  onOpenUpload,
}: DocumentGroupOverviewProps) {
  if (!group) {
    return (
      <Paper
        component="section"
        aria-label="Document series overview"
        data-testid="document-group-overview"
        sx={{ p: 4, textAlign: 'center', minWidth: 0 }}
      >
        <DescriptionOutlinedIcon color="disabled" sx={{ fontSize: 44, mb: 1 }} />
        <Typography variant="h6" sx={{ mb: 0.75 }}>
          Select a document type
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Pick a document group on the left to view its aggregated coverage and totals, or expand it
          to inspect an individual PDF.
        </Typography>
      </Paper>
    );
  }

  const owners: Record<string, string> = { ...(ownerLabels || DEFAULT_OWNER_LABELS) };
  const ownerLabel = group.doc_owner ? owners[group.doc_owner] || group.doc_owner : 'Unassigned';
  const title = formatSeriesTitle(group);
  const dateSpan = formatSeriesDateSpan(group);
  const kpiCards = buildTotalsCards(group.totals);

  return (
    <Paper
      component="section"
      aria-label="Document series overview"
      data-testid="document-group-overview"
      sx={{
        p: { xs: 2, sm: 2.5 },
        display: 'flex',
        flexDirection: 'column',
        gap: 2.5,
        minWidth: 0,
      }}
    >
      {/* Header */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 1.5,
        }}
      >
        <Box sx={{ minWidth: 0, flex: '1 1 260px' }}>
          <Typography variant="h6" sx={{ wordBreak: 'break-word' }}>
            {title}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
            {group.active_count} active document{group.active_count === 1 ? '' : 's'}
            {group.archived_count > 0 ? ` · ${group.archived_count} archived` : ''} · {dateSpan}
          </Typography>
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 1, flexWrap: 'wrap' }}>
            <StatusChip label={ownerLabel} color="info" />
            <StatusChip label={CADENCE_LABELS[group.cadence] || group.cadence} />
            {group.missing_count > 0 ? (
              <StatusChip
                label={`${group.missing_count} missing period${group.missing_count === 1 ? '' : 's'}`}
                color="warning"
              />
            ) : group.cadence !== 'none' ? (
              <StatusChip label="Coverage complete" color="success" />
            ) : null}
            {group.totals.is_non_taxable_wrapper ? (
              <StatusChip label="Non-taxable · excluded from tax math" />
            ) : null}
            {group.totals.superseded_by === 'w2' ? (
              <StatusChip label="Superseded by W-2 — not double-counted in taxes" color="info" />
            ) : group.totals.superseded_by === '1099' ? (
              <StatusChip label="Superseded by 1099 — not double-counted in taxes" color="info" />
            ) : null}
          </Stack>
        </Box>

        {onOpenUpload ? (
          <Button
            type="button"
            variant="outlined"
            size="small"
            startIcon={<CloudUploadIcon />}
            onClick={onOpenUpload}
          >
            Upload PDF
          </Button>
        ) : null}
      </Box>

      {/* Aggregated Totals */}
      {kpiCards.length > 0 ? (
        <Box>
          <Typography variant="subtitle2" sx={{ mb: 1 }}>
            Aggregated Totals
          </Typography>
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: {
                xs: '1fr',
                sm: 'repeat(2, minmax(0, 1fr))',
                md: 'repeat(3, minmax(0, 1fr))',
              },
              gap: 1.25,
            }}
          >
            {kpiCards.map((card) => (
              <KpiCard key={card.key} label={card.label} value={card.value} />
            ))}
          </Box>
          {group.totals.superseded_line_items_count > 0 && !group.totals.is_non_taxable_wrapper ? (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', mt: 0.75 }}
            >
              Totals reflect deduplicated series figures ({group.totals.superseded_line_items_count}{' '}
              earlier YTD or superseded line item
              {group.totals.superseded_line_items_count === 1 ? '' : 's'} excluded to avoid
              double-counting).
            </Typography>
          ) : null}
        </Box>
      ) : null}

      {/* Period Coverage & Missing Periods */}
      {group.cadence !== 'none' && group.year_coverages.length > 0 ? (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Typography variant="subtitle2">Period Coverage</Typography>
          {group.year_coverages.map((cov) => {
            const missingSlots = cov.slots.filter((s) => s.status === 'missing');
            const ignoredSlots = cov.slots.filter((s) => s.status === 'ignored');
            const yearCards = group.year_coverages.length > 1 ? buildTotalsCards(cov.totals) : [];

            return (
              <Paper key={cov.tax_year} variant="outlined" sx={{ p: 1.5 }}>
                <Stack spacing={1.25}>
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 1,
                    }}
                  >
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                      {cov.tax_year} · {cov.present_count}/{cov.slots.length} periods present
                    </Typography>
                    <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
                      {cov.superseded_by_w2 ? (
                        <StatusChip label="W-2 on file" color="info" />
                      ) : null}
                      {cov.superseded_by_1099 ? (
                        <StatusChip label="1099 on file" color="info" />
                      ) : null}
                      {cov.missing_count > 0 ? (
                        <StatusChip label={`${cov.missing_count} missing`} color="warning" />
                      ) : (
                        <StatusChip label="No unignored gaps" color="success" />
                      )}
                      {cov.ignored_count > 0 ? (
                        <StatusChip label={`${cov.ignored_count} ignored`} />
                      ) : null}
                    </Stack>
                  </Box>

                  {yearCards.length > 0 ? (
                    <Typography variant="caption" color="text.secondary">
                      {cov.tax_year} totals:{' '}
                      {yearCards.map((c) => `${c.label} ${c.value}`).join(' · ')}
                      {cov.totals.superseded_by === 'w2'
                        ? ' (superseded by W-2)'
                        : cov.totals.superseded_by === '1099'
                          ? ' (superseded by 1099)'
                          : ''}
                    </Typography>
                  ) : null}

                  {cov.slots.length > 0 ? (
                    <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
                      {cov.slots.map((slot) => {
                        if (slot.status === 'present') {
                          const targetDocId = slot.document_ids[0] ?? null;
                          return (
                            <Tooltip
                              key={slot.period_key}
                              title={
                                targetDocId
                                  ? `Click to inspect document for ${slot.label}`
                                  : slot.label
                              }
                            >
                              <Chip
                                size="small"
                                icon={<CheckCircleOutlinedIcon />}
                                label={slot.label}
                                color="success"
                                variant="outlined"
                                clickable={Boolean(targetDocId)}
                                onClick={() => {
                                  if (targetDocId) onSelectDoc(targetDocId);
                                }}
                              />
                            </Tooltip>
                          );
                        }
                        if (slot.status === 'ignored') {
                          return (
                            <Tooltip
                              key={slot.period_key}
                              title={
                                slot.ignore_reason
                                  ? `Ignored: ${slot.ignore_reason}`
                                  : 'Ignored missing period'
                              }
                            >
                              <Chip
                                size="small"
                                icon={<DoNotDisturbOnOutlinedIcon />}
                                label={`${slot.label} (Ignored)`}
                                variant="outlined"
                                sx={{ opacity: 0.7 }}
                              />
                            </Tooltip>
                          );
                        }
                        return (
                          <Chip
                            key={slot.period_key}
                            size="small"
                            icon={<WarningAmberOutlinedIcon />}
                            label={slot.label}
                            color="warning"
                            variant="filled"
                          />
                        );
                      })}
                    </Stack>
                  ) : null}

                  {missingSlots.length > 0 ? (
                    <Alert
                      severity={cov.superseded_by_w2 || cov.superseded_by_1099 ? 'info' : 'warning'}
                      data-testid={`missing-periods-alert-${cov.tax_year}`}
                    >
                      <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.75 }}>
                        Missing {missingSlots.length} time period
                        {missingSlots.length === 1 ? '' : 's'} in {cov.tax_year}
                        {cov.superseded_by_w2
                          ? ' (W-2 is on file, so annual tax totals are unaffected)'
                          : ''}
                      </Typography>
                      <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
                        {missingSlots.map((slot) => {
                          const busyKey = `${group.series_key}:${cov.tax_year}:${slot.period_key}`;
                          const isBusy = mutatingPeriodKey === busyKey;
                          return (
                            <Button
                              key={slot.period_key}
                              type="button"
                              size="small"
                              variant="outlined"
                              color="inherit"
                              disabled={mutatingPeriodKey !== null}
                              data-testid={`ignore-period-btn-${slot.period_key}`}
                              onClick={() =>
                                onIgnoreMissingPeriod(
                                  group.series_key,
                                  cov.tax_year,
                                  slot.period_key,
                                )
                              }
                            >
                              {isBusy ? 'Ignoring...' : `Ignore ${slot.label}`}
                            </Button>
                          );
                        })}
                      </Stack>
                    </Alert>
                  ) : null}

                  {ignoredSlots.length > 0 ? (
                    <Box
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 0.75,
                        pt: 0.5,
                      }}
                    >
                      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                        Ignored periods:
                      </Typography>
                      {ignoredSlots.map((slot) => {
                        const busyKey = `${group.series_key}:${cov.tax_year}:${slot.period_key}`;
                        const isBusy = mutatingPeriodKey === busyKey;
                        return (
                          <Button
                            key={slot.period_key}
                            type="button"
                            size="small"
                            variant="text"
                            startIcon={<UndoIcon fontSize="small" />}
                            disabled={mutatingPeriodKey !== null}
                            data-testid={`unignore-period-btn-${slot.period_key}`}
                            onClick={() =>
                              onUnignoreMissingPeriod(
                                group.series_key,
                                cov.tax_year,
                                slot.period_key,
                              )
                            }
                          >
                            {isBusy ? 'Restoring...' : `Restore ${slot.label}`}
                          </Button>
                        );
                      })}
                    </Box>
                  ) : null}
                </Stack>
              </Paper>
            );
          })}
        </Box>
      ) : null}

      <Divider />

      {/* Documents Table */}
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        <Typography variant="subtitle2">
          Documents in this Group ({group.documents.length})
        </Typography>
        <ResponsiveTableBox>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Period</TableCell>
                <TableCell>Filename</TableCell>
                <TableCell>Year</TableCell>
                <TableCell>Status</TableCell>
                <TableCell align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {group.documents.map((member) => {
                const doc = member.document;
                const isArchived = doc.status !== 'active';
                const isBusy = mutatingDocId === doc.id;
                const statusBadge = formatDocumentStatusBadge(doc.status);
                const parseBadge = doc.parse_status ? getConfidenceBadge(doc.parse_status) : null;

                return (
                  <TableRow key={doc.id} hover sx={isArchived ? { opacity: 0.7 } : undefined}>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      {member.period_label || '—'}
                    </TableCell>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontWeight: 600, wordBreak: 'break-word' }}>
                        {doc.original_filename}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        {doc.page_count ?? 0}p · {formatBytes(doc.size_bytes)} ·{' '}
                        {member.line_items_count} item{member.line_items_count === 1 ? '' : 's'}
                      </Typography>
                    </TableCell>
                    <TableCell>{doc.tax_year ?? 'Unassigned'}</TableCell>
                    <TableCell>
                      <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
                        <StatusChip label={statusBadge.label} color={statusBadge.color} />
                        {parseBadge && !isArchived ? <StatusChip label={parseBadge.label} /> : null}
                      </Stack>
                    </TableCell>
                    <TableCell align="right">
                      <Stack direction="row" spacing={0.5} sx={{ justifyContent: 'flex-end' }}>
                        <Button
                          type="button"
                          size="small"
                          variant="outlined"
                          startIcon={<VisibilityOutlinedIcon fontSize="small" />}
                          onClick={() => onSelectDoc(doc.id)}
                          data-testid={`inspect-doc-btn-${doc.id}`}
                        >
                          Inspect
                        </Button>
                        {isArchived ? (
                          <Button
                            type="button"
                            size="small"
                            variant="outlined"
                            color="success"
                            startIcon={<RestoreFromTrashOutlinedIcon fontSize="small" />}
                            disabled={mutatingDocId !== null}
                            onClick={() => onRestoreDoc(doc)}
                            data-testid={`restore-doc-btn-${doc.id}`}
                          >
                            {isBusy ? 'Restoring...' : 'Restore'}
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="small"
                            variant="outlined"
                            startIcon={<ArchiveOutlinedIcon fontSize="small" />}
                            disabled={mutatingDocId !== null}
                            onClick={() => onArchiveDoc(doc)}
                            data-testid={`archive-doc-btn-${doc.id}`}
                          >
                            {isBusy ? 'Archiving...' : 'Archive'}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="small"
                          variant="outlined"
                          color="error"
                          startIcon={<DeleteOutlinedIcon fontSize="small" />}
                          disabled={mutatingDocId !== null}
                          onClick={() => onRequestDeleteDoc(doc)}
                          data-testid={`delete-doc-btn-${doc.id}`}
                        >
                          Delete
                        </Button>
                      </Stack>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </ResponsiveTableBox>
      </Box>
    </Paper>
  );
}
