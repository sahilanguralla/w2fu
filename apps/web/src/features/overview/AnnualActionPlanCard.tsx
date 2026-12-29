import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import type { ChipProps } from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Typography from '@mui/material/Typography';
import React from 'react';
import { ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import { formatCurrency, formatPercent } from '../../shared/formatters';
import type {
  AnnualPenaltyOverview,
  GuidedAgencyRowModel,
  GuidedOverviewModel,
} from './overview-helpers';

export interface AnnualActionPlanCardProps {
  model: GuidedOverviewModel;
  annualPenaltyOverview: AnnualPenaltyOverview | null;
  penaltyDetailsOpen: boolean;
  onTogglePenaltyDetails: () => void;
  onRecordPayment: (agency: GuidedAgencyRowModel) => void;
  onOpenQuarterly: () => void;
}

export default function AnnualActionPlanCard({
  model,
  annualPenaltyOverview,
  penaltyDetailsOpen,
  onTogglePenaltyDetails,
  onRecordPayment,
  onOpenQuarterly,
}: AnnualActionPlanCardProps) {
  const { actionPlan, basis, remainingPaychecks, nyProjectedDeltaCents, scheduleAiProjectedNote } =
    model;
  const isProjected = basis === 'projected';
  const basisLabel = isProjected
    ? `Year-End Estimate · +${remainingPaychecks} paycheck${remainingPaychecks === 1 ? '' : 's'}`
    : 'Current So Far';

  const hasStep1 = actionPlan.step1PayNowCents > 0;
  const hasPenaltyInfo = Boolean(
    annualPenaltyOverview &&
    (annualPenaltyOverview.hasPenaltyRisk || annualPenaltyOverview.totalPotentialPenaltyCents > 0),
  );
  const step2AllClear = actionPlan.step2CashDueCents === 0;

  let step2Subtitle = 'Total remaining tax balance';
  if (actionPlan.step2CashDueCents > 0 && hasStep1) {
    step2Subtitle = 'Remaining cash due after Step 1';
  } else if (step2AllClear && actionPlan.totalExpectedRefundsCents > 0) {
    step2Subtitle = 'Expected refund when you file';
  } else if (step2AllClear) {
    step2Subtitle = 'All agencies covered';
  }

  let step2PrimaryText = '$0.00';
  if (actionPlan.step2CashDueCents > 0) {
    step2PrimaryText = formatCurrency(actionPlan.step2CashDueCents);
  } else if (actionPlan.totalExpectedRefundsCents > 0) {
    step2PrimaryText = `Refund ${formatCurrency(actionPlan.totalExpectedRefundsCents)}`;
  }

  let step2FooterText = 'No penalty for waiting until your return due date.';
  if (actionPlan.laterQuartersSafeHarborCents > 0) {
    step2FooterText = `Includes ${formatCurrency(actionPlan.laterQuartersSafeHarborCents)} in upcoming quarterly Safe Harbor installments — see Quarterly Schedule for future dates.`;
  } else if (hasStep1 && actionPlan.step2CashDueCents > 0) {
    step2FooterText = `Once Step 1 is paid, you can wait until ${actionPlan.filingDueDateLabel} for the rest with no penalty.`;
  }

  const penaltyAprSummary = annualPenaltyOverview?.rows
    .filter((r) => !r.isExempt && (r.potentialPenaltyCents > 0 || r.remainingShortfallCents > 0))
    .map((r) => `${r.label} ${formatPercent(r.annualRate, { digits: 1, isFraction: true })} APR`);

  return (
    <Card
      component="section"
      aria-label="Annual tax action plan"
      data-testid="annual-action-plan"
      sx={{ borderColor: 'primary.main' }}
    >
      <CardContent sx={{ p: { xs: 2, sm: 2.5 }, '&:last-child': { pb: { xs: 2, sm: 2.5 } } }}>
        <Stack spacing={2.25}>
          {/* Plain-English Verdict Header */}
          <Box
            sx={{
              display: 'flex',
              alignItems: { xs: 'flex-start', sm: 'baseline' },
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 1.5,
            }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Typography
                variant="caption"
                color="primary.main"
                sx={{
                  textTransform: 'uppercase',
                  letterSpacing: '0.06em',
                  fontWeight: 700,
                  display: 'block',
                }}
              >
                Your {actionPlan.taxYear} Action Plan · {basisLabel}
              </Typography>
              <Typography variant="h6" sx={{ mt: 0.35, lineHeight: 1.3 }}>
                {actionPlan.verdictText}
              </Typography>
            </Box>

            <Typography variant="caption" color="text.secondary">
              Total tax{' '}
              <Box
                component="span"
                className="mono-value"
                sx={{ fontWeight: 700, color: 'text.primary' }}
              >
                {formatCurrency(actionPlan.totalTaxCents)}
              </Box>{' '}
              − Already paid{' '}
              <Box
                component="span"
                className="mono-value"
                sx={{ fontWeight: 700, color: 'text.primary' }}
              >
                {formatCurrency(actionPlan.totalPaidCents)}
              </Box>
              {actionPlan.totalDirectPaidCents > 0
                ? ` (incl. ${formatCurrency(actionPlan.totalDirectPaidCents)} direct)`
                : ''}
            </Typography>
          </Box>

          {/* Two-Step Action Timeline */}
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
              gap: 2,
            }}
          >
            {/* Step 1: Avoid Penalties */}
            <Paper
              variant="outlined"
              data-testid="annual-penalty-panel"
              sx={{
                p: 2,
                borderColor: hasStep1 || hasPenaltyInfo ? 'warning.main' : 'success.main',
                display: 'flex',
                flexDirection: 'column',
                gap: 1.25,
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 1.5,
                }}
              >
                <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0 }}>
                  <Box
                    aria-hidden="true"
                    sx={{
                      width: 26,
                      height: 26,
                      borderRadius: '50%',
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 12,
                      fontWeight: 700,
                      bgcolor: hasStep1 ? 'warning.main' : 'success.main',
                      color: 'common.white',
                    }}
                  >
                    {hasStep1 ? '1' : '✓'}
                  </Box>
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700, lineHeight: 1.25 }}>
                      Step 1 · Before {actionPlan.step1DeadlineLabel} (Avoid Penalties)
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      Minimum required before filing
                    </Typography>
                  </Box>
                </Stack>

                <Typography
                  variant="subtitle1"
                  className="mono-value"
                  sx={{
                    fontWeight: 700,
                    whiteSpace: 'nowrap',
                    color: hasStep1 ? 'warning.main' : 'success.main',
                  }}
                >
                  {formatCurrency(actionPlan.step1PayNowCents)}
                </Typography>
              </Box>

              <Typography variant="body2" color="text.secondary">
                {actionPlan.step1SummaryText}
              </Typography>

              {hasPenaltyInfo && annualPenaltyOverview ? (
                <Stack
                  direction="row"
                  spacing={1}
                  useFlexGap
                  sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                >
                  <StatusChip
                    label={`Est. Penalty If Unpaid: ${formatCurrency(
                      annualPenaltyOverview.totalPotentialPenaltyCents,
                    )}`}
                    color="error"
                  />
                  {penaltyAprSummary && penaltyAprSummary.length > 0 ? (
                    <Typography variant="caption" color="text.secondary" className="mono-value">
                      {penaltyAprSummary.join(' · ')}
                    </Typography>
                  ) : null}
                </Stack>
              ) : null}

              <Stack
                direction="row"
                spacing={1}
                useFlexGap
                sx={{ mt: 'auto', pt: 0.5, flexWrap: 'wrap', alignItems: 'center' }}
              >
                {actionPlan.step1SingleAgency ? (
                  <Button
                    type="button"
                    variant="contained"
                    size="small"
                    data-testid="action-plan-record-payment"
                    onClick={() => onRecordPayment(actionPlan.step1SingleAgency!)}
                  >
                    Record {actionPlan.step1SingleAgency.name} Payment →
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant={actionPlan.step1SingleAgency ? 'text' : 'outlined'}
                  size="small"
                  data-testid="annual-penalty-open-quarterly"
                  onClick={onOpenQuarterly}
                >
                  View Quarterly Schedule →
                </Button>
                {hasPenaltyInfo &&
                annualPenaltyOverview &&
                annualPenaltyOverview.rows.length > 0 ? (
                  <Button
                    type="button"
                    variant="text"
                    size="small"
                    endIcon={penaltyDetailsOpen ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                    onClick={onTogglePenaltyDetails}
                  >
                    {penaltyDetailsOpen ? 'Hide penalty math' : 'Penalty math'}
                  </Button>
                ) : null}
              </Stack>
            </Paper>

            {/* Step 2: Final Balance by April 15 */}
            <Paper
              variant="outlined"
              data-testid="annual-step2-panel"
              sx={{
                p: 2,
                display: 'flex',
                flexDirection: 'column',
                gap: 1.25,
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 1.5,
                }}
              >
                <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0 }}>
                  <Box
                    aria-hidden="true"
                    sx={{
                      width: 26,
                      height: 26,
                      borderRadius: '50%',
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 12,
                      fontWeight: 700,
                      border: 1,
                      borderColor: step2AllClear ? 'success.main' : 'divider',
                      bgcolor: step2AllClear ? 'success.main' : 'action.hover',
                      color: step2AllClear ? 'common.white' : 'text.primary',
                    }}
                  >
                    {step2AllClear ? '✓' : '2'}
                  </Box>
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700, lineHeight: 1.25 }}>
                      Step 2 · By {actionPlan.filingDueDateLabel} (Final Balance)
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {step2Subtitle}
                    </Typography>
                  </Box>
                </Stack>

                <Typography
                  variant="subtitle1"
                  className="mono-value"
                  sx={{
                    fontWeight: 700,
                    whiteSpace: 'nowrap',
                    color: step2AllClear ? 'success.main' : 'text.primary',
                  }}
                >
                  {step2PrimaryText}
                </Typography>
              </Box>

              <Stack spacing={0.5}>
                {actionPlan.step2AgencyItems.length > 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    {actionPlan.step2AgencyItems.map((item, idx) => (
                      <React.Fragment key={item.key}>
                        {idx > 0 ? ' · ' : ''}
                        {item.name}{' '}
                        <Box
                          component="span"
                          className="mono-value"
                          sx={{ fontWeight: 700, color: 'text.primary' }}
                        >
                          {formatCurrency(item.amountCents)}
                        </Box>
                      </React.Fragment>
                    ))}
                  </Typography>
                ) : null}

                {actionPlan.refundAgencyItems.length > 0 ? (
                  <Typography variant="body2" sx={{ color: 'success.main', fontWeight: 600 }}>
                    Expected refund:{' '}
                    {actionPlan.refundAgencyItems
                      .map((item) => `${item.name} ${formatCurrency(item.amountCents)}`)
                      .join(' · ')}
                  </Typography>
                ) : null}

                {actionPlan.step2AgencyItems.length === 0 &&
                actionPlan.refundAgencyItems.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    Every active agency is covered with $0.00 remaining.
                  </Typography>
                ) : null}
              </Stack>

              <Typography variant="caption" color="text.secondary" sx={{ mt: 'auto', pt: 0.5 }}>
                {step2FooterText}
              </Typography>
            </Paper>
          </Box>

          {/* Collapsible Full Penalty Math Table */}
          {hasPenaltyInfo && annualPenaltyOverview ? (
            <Collapse in={penaltyDetailsOpen} unmountOnExit>
              <Stack spacing={1.25}>
                <ResponsiveTableBox>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Tax Agency</TableCell>
                        <TableCell align="right">Rate (APR)</TableCell>
                        <TableCell>Status</TableCell>
                        <TableCell align="right">Minimum Needed (Safe Harbor)</TableCell>
                        <TableCell align="right">Accrued to Date</TableCell>
                        <TableCell align="right">Avoidable</TableCell>
                        <TableCell align="right">Est. Penalty If Unpaid</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {annualPenaltyOverview.rows.map((row) => {
                        const rowStatusLabel = row.isExempt
                          ? 'Exempt'
                          : row.safeHarborMet
                            ? 'Safe'
                            : 'Penalty Risk';
                        const rowStatusColor: ChipProps['color'] =
                          row.isExempt || row.safeHarborMet ? 'success' : 'error';
                        return (
                          <TableRow key={row.key} hover>
                            <TableCell sx={{ fontWeight: 600 }}>{row.label}</TableCell>
                            <TableCell align="right" className="mono-value">
                              {formatPercent(row.annualRate, { digits: 1, isFraction: true })}
                            </TableCell>
                            <TableCell>
                              <StatusChip label={rowStatusLabel} color={rowStatusColor} />
                            </TableCell>
                            <TableCell align="right" className="mono-value">
                              {formatCurrency(row.remainingShortfallCents)}
                            </TableCell>
                            <TableCell align="right" className="mono-value">
                              {formatCurrency(row.accruedCents)}
                            </TableCell>
                            <TableCell
                              align="right"
                              className="mono-value"
                              sx={{ color: 'success.main', fontWeight: 600 }}
                            >
                              {formatCurrency(row.avoidableCents)}
                            </TableCell>
                            <TableCell
                              align="right"
                              className="mono-value"
                              sx={{
                                fontWeight: 700,
                                color:
                                  row.potentialPenaltyCents > 0 ? 'error.main' : 'text.primary',
                              }}
                            >
                              {formatCurrency(row.potentialPenaltyCents)}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </ResponsiveTableBox>
                {annualPenaltyOverview.isTaxYearStillOpen ? (
                  <Typography variant="caption" color="text.secondary">
                    Tip: Extra paycheck withholding completed by Dec 31, {actionPlan.taxYear} is
                    treated as paid evenly across all 4 quarters, whereas direct estimated payments
                    stop penalty accrual from the date paid.
                  </Typography>
                ) : null}
              </Stack>
            </Collapse>
          ) : null}

          {/* Year-End Estimate Delta & Schedule AI Notes */}
          {isProjected && nyProjectedDeltaCents !== 0 ? (
            <Alert severity="info" role="status">
              Including {remainingPaychecks} remaining regular paycheck
              {remainingPaychecks === 1 ? '' : 's'} changes projected worldwide income, which shifts
              New York&apos;s allocated tax by{' '}
              <Box component="span" className="mono-value" sx={{ fontWeight: 700 }}>
                {formatCurrency(nyProjectedDeltaCents, { showSign: true })}
              </Box>{' '}
              relative to Current So Far (NY Form IT-203 rates depend on worldwide AGI).
            </Alert>
          ) : null}

          {scheduleAiProjectedNote ? (
            <Alert severity="info" role="status">
              Schedule AI annualization applies to recorded dated events in{' '}
              <strong>Current So Far</strong> mode. Year-End Estimate uses standard Safe Harbor
              installments.
            </Alert>
          ) : null}
        </Stack>
      </CardContent>
    </Card>
  );
}
