import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip, { type ChipProps } from '@mui/material/Chip';
import Paper from '@mui/material/Paper';
import TableContainer from '@mui/material/TableContainer';
import Typography from '@mui/material/Typography';
import React from 'react';

export interface KpiCardProps {
  label: string;
  value: string;
  hint?: string;
  highlight?: boolean;
  valueColor?: 'default' | 'success' | 'warning' | 'error' | 'primary';
  testId?: string;
}

export function KpiCard({
  label,
  value,
  hint,
  highlight = false,
  valueColor = 'default',
  testId,
}: KpiCardProps) {
  const colorMap: Record<NonNullable<KpiCardProps['valueColor']>, string> = {
    default: 'text.primary',
    success: 'success.main',
    warning: 'warning.main',
    error: 'error.main',
    primary: 'primary.main',
  };

  return (
    <Card
      data-testid={testId}
      sx={
        highlight
          ? {
              borderColor: 'primary.main',
              bgcolor: (theme) =>
                theme.palette.mode === 'dark'
                  ? 'rgba(45, 212, 191, 0.08)'
                  : 'rgba(15, 118, 110, 0.04)',
            }
          : undefined
      }
    >
      <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 700 }}
        >
          {label}
        </Typography>
        <Typography
          variant="h6"
          className="mono-value"
          sx={{ mt: 0.5, fontWeight: 700, color: colorMap[valueColor], wordBreak: 'break-word' }}
        >
          {value}
        </Typography>
        {hint ? (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
            {hint}
          </Typography>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function StatusChip({
  label,
  color = 'default',
  variant = 'outlined',
  testId,
}: {
  label: string;
  color?: ChipProps['color'];
  variant?: ChipProps['variant'];
  testId?: string;
}) {
  return (
    <Chip
      label={label}
      color={color}
      variant={variant}
      size="small"
      data-testid={testId}
      sx={{ fontWeight: 600 }}
    />
  );
}

export function ResponsiveTableBox({ children, id }: { children: React.ReactNode; id?: string }) {
  return (
    <TableContainer
      component={Paper}
      id={id}
      sx={{ width: '100%', maxWidth: '100%', overflowX: 'auto' }}
    >
      {children}
    </TableContainer>
  );
}

export function SectionHeader({
  kicker,
  title,
  subtitle,
  action,
}: {
  kicker?: string;
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
}) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: { xs: 'flex-start', sm: 'center' },
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 1.5,
      }}
    >
      <Box sx={{ minWidth: 0 }}>
        {kicker ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 700 }}
          >
            {kicker}
          </Typography>
        ) : null}
        <Typography variant="h6" sx={{ lineHeight: 1.25 }}>
          {title}
        </Typography>
        {subtitle ? (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
            {subtitle}
          </Typography>
        ) : null}
      </Box>
      {action ? (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>{action}</Box>
      ) : null}
    </Box>
  );
}
