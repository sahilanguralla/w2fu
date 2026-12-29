import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import type { ChipProps } from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import Stack from '@mui/material/Stack';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type { AnnualTaxesResult } from '@w2fu/shared';
import React from 'react';
import { StatusChip } from '../../shared/components/UiPrimitives';
import { formatCurrency, formatPercent } from '../../shared/formatters';
import type { GuidedAgencyRowModel, OverviewBasis } from './overview-helpers';

interface DetailLine {
  label: string;
  value: string;
  emphasize?: boolean;
}

function buildFormDetailLines(
  agency: GuidedAgencyRowModel,
  annual: AnnualTaxesResult,
): DetailLine[] {
  if (agency.key === 'federal') {
    const fed = annual.federal;
    return [
      { label: 'Wages', value: formatCurrency(fed.wages_cents) },
      { label: 'Federal AGI', value: formatCurrency(fed.agi_cents) },
      { label: 'Standard Deduction', value: formatCurrency(fed.std_deduction_cents) },
      { label: 'Taxable Income', value: formatCurrency(fed.taxable_income_cents) },
      { label: 'Ordinary Income Tax', value: formatCurrency(fed.ordinary_tax_cents) },
      { label: 'LTCG / Qual. Div Tax', value: formatCurrency(fed.ltcg_tax_cents) },
      { label: 'Additional Medicare Tax', value: formatCurrency(fed.addl_medicare_tax_cents) },
      { label: 'Net Investment Income Tax (NIIT)', value: formatCurrency(fed.niit_tax_cents) },
      {
        label: 'Foreign Tax Credit Applied',
        value: formatCurrency(fed.foreign_tax_credit_applied_cents),
      },
      {
        label: 'Excess Social Security Credit',
        value: formatCurrency(fed.excess_oasdi_credit_cents),
      },
    ];
  }

  if (agency.stateCode === 'CA' && annual.california) {
    const ca = annual.california;
    return [
      { label: 'California AGI', value: formatCurrency(ca.agi_cents) },
      { label: 'HSA Add-Back (Non-Conformity)', value: formatCurrency(ca.hsa_addback_cents) },
      { label: 'CA Commuter Add-Back', value: formatCurrency(ca.ca_commuter_addback_cents) },
      { label: 'Standard Deduction', value: formatCurrency(ca.std_deduction_cents) },
      { label: 'Taxable Income', value: formatCurrency(ca.taxable_income_cents) },
      { label: 'Schedule Y Tax', value: formatCurrency(ca.schedule_y_tax_cents) },
      {
        label: 'Personal Exemption Credit',
        value: formatCurrency(ca.personal_exemption_credit_cents),
      },
      { label: 'Mental Health Services Tax', value: formatCurrency(ca.mental_health_tax_cents) },
      { label: 'Other State Tax Credit (OSTC)', value: formatCurrency(ca.ostc_cents) },
      { label: 'CA SDI Tax (YTD)', value: formatCurrency(ca.casdi_tax_cents) },
    ];
  }

  if (agency.stateCode === 'NY' && annual.new_york) {
    const ny = annual.new_york;
    return [
      { label: 'Worldwide NY AGI', value: formatCurrency(ny.agi_cents) },
      { label: 'NY-Sourced Wages', value: formatCurrency(ny.ny_sourced_wages_cents) },
      { label: 'NY Standard Deduction', value: formatCurrency(ny.std_deduction_cents) },
      { label: 'NY Base Total Tax', value: formatCurrency(ny.base_total_tax_cents) },
      {
        label: 'NY Income Allocation',
        value: formatPercent(ny.ny_income_pct, { digits: 2, isFraction: true }),
      },
      { label: 'Allocated NY Tax', value: formatCurrency(ny.total_tax_cents), emphasize: true },
    ];
  }

  const stData = agency.stateCode ? annual.states?.[agency.stateCode] : undefined;
  if (stData && 'sdi_tax_cents' in stData) {
    return [
      { label: `${stData.state_code} AGI / Sourced`, value: formatCurrency(stData.agi_cents) },
      { label: 'Standard Deduction', value: formatCurrency(stData.std_deduction_cents) },
      { label: 'Taxable Income', value: formatCurrency(stData.taxable_income_cents) },
      {
        label: 'Effective Rate',
        value: formatPercent(stData.effective_rate || 0, { digits: 2, isFraction: true }),
      },
      { label: 'SDI / Local Tax', value: formatCurrency(stData.sdi_tax_cents) },
      { label: 'Engine Mode', value: stData.notes || stData.engine_type || 'Standard' },
    ];
  }

  return [];
}

function resolveAgencyStatusChip(agency: GuidedAgencyRowModel): {
  label: string;
  color: ChipProps['color'];
} {
  if (!agency.hasIncomeTax) {
    return { label: 'No Income Tax', color: 'success' };
  }
  if (agency.needsConfiguration) {
    return { label: 'Configure Rate', color: 'warning' };
  }
  if (agency.isPenaltyRisk) {
    return { label: 'Penalty risk', color: 'warning' };
  }
  return { label: 'Safe', color: 'success' };
}

function DetailRow({ label, value, emphasize = false }: DetailLine) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 2,
        py: 0.45,
      }}
    >
      <Typography
        variant="caption"
        color={emphasize ? 'text.primary' : 'text.secondary'}
        sx={{ fontWeight: emphasize ? 700 : 400 }}
      >
        {label}
      </Typography>
      <Typography
        variant="caption"
        className="mono-value"
        sx={{
          fontWeight: emphasize ? 700 : 500,
          textAlign: 'right',
          whiteSpace: 'nowrap',
        }}
      >
        {value}
      </Typography>
    </Box>
  );
}

export interface GuidedAgencyRowProps {
  agency: GuidedAgencyRowModel;
  annual: AnnualTaxesResult;
  basis: OverviewBasis;
  nyProjectedDeltaCents: number;
  expanded: boolean;
  onToggle: () => void;
  onPayNow: (agency: GuidedAgencyRowModel) => void;
}

export default function GuidedAgencyRow({
  agency,
  annual,
  basis,
  nyProjectedDeltaCents,
  expanded,
  onToggle,
  onPayNow,
}: GuidedAgencyRowProps) {
  const statusChip = resolveAgencyStatusChip(agency);
  const formLines = buildFormDetailLines(agency, annual);

  const paymentLines: DetailLine[] = [
    { label: 'Total Tax', value: formatCurrency(agency.totalTaxCents) },
    {
      label: 'Withheld from Pay / RSUs',
      value: agency.rawWithheldCents > 0 ? `-${formatCurrency(agency.rawWithheldCents)}` : '$0.00',
    },
    ...(agency.excessOasdiCreditCents > 0
      ? [
          {
            label: 'Excess Social Security Credit',
            value: `-${formatCurrency(agency.excessOasdiCreditCents)}`,
          },
        ]
      : []),
    {
      label: 'Direct Estimated Payments',
      value: agency.directPaidCents > 0 ? `-${formatCurrency(agency.directPaidCents)}` : '$0.00',
    },
    {
      label: agency.balanceInfo.label,
      value: agency.balanceInfo.amountText,
      emphasize: true,
    },
  ];

  const showNyDeltaNote =
    agency.stateCode === 'NY' && basis === 'projected' && nyProjectedDeltaCents !== 0;

  return (
    <Card
      component="article"
      data-testid={`agency-row-${agency.key}`}
      sx={{
        borderColor: agency.isPenaltyRisk ? 'warning.main' : 'divider',
      }}
    >
      <CardContent sx={{ p: { xs: 2, sm: 2.25 }, '&:last-child': { pb: { xs: 2, sm: 2.25 } } }}>
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: '1fr', md: 'repeat(12, minmax(0, 1fr))' },
            gap: 2,
            alignItems: 'center',
          }}
        >
          {/* Agency Identity */}
          <Box sx={{ gridColumn: { xs: 'auto', md: 'span 3' }, minWidth: 0 }}>
            <Stack
              direction="row"
              spacing={1}
              useFlexGap
              sx={{ alignItems: 'center', flexWrap: 'wrap' }}
            >
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                {agency.name}
              </Typography>
              <StatusChip label={statusChip.label} color={statusChip.color} />
            </Stack>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.4 }}>
              {agency.roleLabel} · {agency.formLabel}
            </Typography>
          </Box>

          {/* Visual Paid Bar with Safe Harbor Cutoff Tick */}
          <Box sx={{ gridColumn: { xs: 'auto', md: 'span 5' }, minWidth: 0 }}>
            <Stack spacing={0.75}>
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: 1,
                  flexWrap: 'wrap',
                }}
              >
                <Typography variant="caption" color="text.secondary">
                  Paid{' '}
                  <Box
                    component="span"
                    className="mono-value"
                    sx={{ fontWeight: 700, color: 'text.primary' }}
                  >
                    {formatCurrency(agency.alreadyPaidCents)}
                  </Box>{' '}
                  of{' '}
                  <Box component="span" className="mono-value">
                    {formatCurrency(agency.totalTaxCents)}
                  </Box>
                </Typography>
                <Typography variant="caption" className="mono-value" sx={{ fontWeight: 700 }}>
                  {agency.totalPaidPct}%
                </Typography>
              </Box>

              {/* Segmented Track + Vertical Cutoff Marker */}
              <Box
                className="coverage-progress"
                role="progressbar"
                aria-valuenow={agency.totalPaidPct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={`${agency.name} tax paid coverage`}
                sx={{
                  position: 'relative',
                  height: 11,
                  borderRadius: 6,
                  bgcolor: 'action.hover',
                  border: 1,
                  borderColor: 'divider',
                  overflow: 'visible',
                }}
              >
                <Box
                  sx={{
                    display: 'flex',
                    width: '100%',
                    height: '100%',
                    borderRadius: 6,
                    overflow: 'hidden',
                  }}
                >
                  {agency.withheldPct > 0 ? (
                    <Box
                      sx={{
                        width: `${agency.withheldPct}%`,
                        height: '100%',
                        bgcolor: agency.isPenaltyRisk ? 'warning.main' : 'primary.main',
                        transition: 'width 200ms ease',
                      }}
                    />
                  ) : null}
                  {agency.directPaidPct > 0 ? (
                    <Box
                      sx={{
                        width: `${agency.directPaidPct}%`,
                        height: '100%',
                        bgcolor: 'success.main',
                        transition: 'width 200ms ease',
                      }}
                    />
                  ) : null}
                </Box>

                {agency.safeHarborCutoffPct !== null ? (
                  <Tooltip
                    title={`Penalty-free cutoff: ${formatCurrency(agency.safeHarborTargetCents)} (${agency.safeHarborRuleLabel})`}
                    arrow
                  >
                    <Box
                      data-testid={`agency-cutoff-${agency.key}`}
                      aria-label={`${agency.name} penalty-free cutoff at ${agency.safeHarborCutoffPct}%`}
                      sx={{
                        position: 'absolute',
                        left: `${agency.safeHarborCutoffPct}%`,
                        top: -3,
                        bottom: -3,
                        width: 2.5,
                        ml: '-1px',
                        borderRadius: 1,
                        bgcolor: 'text.primary',
                        cursor: 'help',
                      }}
                    />
                  </Tooltip>
                ) : null}
              </Box>

              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                {agency.guidanceText}
              </Typography>
            </Stack>
          </Box>

          {/* Plain-English Balance + Actions */}
          <Box
            sx={{
              gridColumn: { xs: 'auto', md: 'span 4' },
              display: 'flex',
              alignItems: 'center',
              justifyContent: { xs: 'space-between', md: 'flex-end' },
              gap: 1.5,
              flexWrap: 'wrap',
            }}
          >
            <Box sx={{ textAlign: { xs: 'left', md: 'right' } }}>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                {agency.balanceInfo.label}
              </Typography>
              <Typography
                variant="h6"
                className="mono-value"
                sx={{
                  fontWeight: 700,
                  lineHeight: 1.2,
                  color: agency.balanceInfo.tone === 'warning' ? 'warning.main' : 'success.main',
                }}
              >
                {agency.balanceInfo.amountText}
              </Typography>
            </Box>

            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              {agency.step1PayNowCents > 0 ? (
                <Button
                  type="button"
                  variant="contained"
                  size="small"
                  data-testid={`agency-pay-now-${agency.key}`}
                  onClick={() => onPayNow(agency)}
                >
                  Pay Now
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outlined"
                size="small"
                data-testid={`agency-details-toggle-${agency.key}`}
                endIcon={expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
                onClick={onToggle}
              >
                {expanded ? 'Hide' : 'Details'}
              </Button>
            </Stack>
          </Box>
        </Box>

        {/* Full-Width Expandable Tax Details */}
        <Collapse in={expanded} unmountOnExit>
          <Divider sx={{ my: 2 }} />
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', md: 'repeat(2, minmax(0, 1fr))' },
              gap: 2.5,
            }}
          >
            <Box>
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{
                  display: 'block',
                  mb: 0.75,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                Payment Summary
              </Typography>
              <Stack divider={<Divider flexItem />}>
                {paymentLines.map((line) => (
                  <DetailRow
                    key={line.label}
                    label={line.label}
                    value={line.value}
                    emphasize={line.emphasize}
                  />
                ))}
              </Stack>
              {showNyDeltaNote ? (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ display: 'block', mt: 1 }}
                >
                  Year-End Estimate shifts NY tax by{' '}
                  <Box component="span" className="mono-value" sx={{ fontWeight: 700 }}>
                    {formatCurrency(nyProjectedDeltaCents, { showSign: true })}
                  </Box>{' '}
                  vs. Current So Far because remaining paychecks change worldwide AGI and New
                  York&apos;s IT-203 effective rate.
                </Typography>
              ) : null}
            </Box>

            {formLines.length > 0 ? (
              <Box>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{
                    display: 'block',
                    mb: 0.75,
                    fontWeight: 700,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                  }}
                >
                  Full Form Math ({agency.formLabel})
                </Typography>
                <Stack divider={<Divider flexItem />}>
                  {formLines.map((line) => (
                    <DetailRow
                      key={line.label}
                      label={line.label}
                      value={line.value}
                      emphasize={line.emphasize}
                    />
                  ))}
                </Stack>
              </Box>
            ) : null}
          </Box>
        </Collapse>
      </CardContent>
    </Card>
  );
}
