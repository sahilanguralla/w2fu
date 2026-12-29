import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import { useTheme } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import type { HistoryCoverage, WealthPeriod, WealthTrendPoint } from '@w2fu/shared';
import React, { useId, useMemo, useState } from 'react';
import { formatCurrency } from '../../shared/formatters';
import { formatCompactCurrency, formatPeriodDeltaLabel } from './wealth-helpers';

export interface NetWorthTrendChartProps {
  points: WealthTrendPoint[];
  period: WealthPeriod;
  coverage: HistoryCoverage;
  baselineDate: string | null;
  title?: string;
  currency?: string;
  height?: number;
}

const VIEW_WIDTH = 720;
const PAD_LEFT = 62;
const PAD_RIGHT = 18;
const PAD_TOP = 16;
const PAD_BOTTOM = 28;

export default function NetWorthTrendChart({
  points,
  period,
  coverage,
  baselineDate,
  title = 'Net worth trend',
  currency = 'USD',
  height = 240,
}: NetWorthTrendChartProps) {
  const theme = useTheme();
  const rawId = useId();
  const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, '');
  const gradId = `w2fu-nw-grad-${safeId}`;
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const plotWidth = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotHeight = height - PAD_TOP - PAD_BOTTOM;

  const chart = useMemo(() => {
    if (points.length === 0) {
      return null;
    }
    const values = points.map((p) => Number(p.net_worth_cents) || 0);
    let minVal = Math.min(...values);
    let maxVal = Math.max(...values);

    if (minVal === maxVal) {
      const pad = Math.max(Math.abs(minVal) * 0.08, 10_000);
      minVal -= pad;
      maxVal += pad;
    } else {
      const span = maxVal - minVal;
      minVal -= span * 0.1;
      maxVal += span * 0.1;
    }

    const range = maxVal - minVal || 1;
    const toX = (idx: number) => {
      if (points.length === 1) {
        return PAD_LEFT + plotWidth / 2;
      }
      return PAD_LEFT + (idx / (points.length - 1)) * plotWidth;
    };
    const toY = (val: number) => PAD_TOP + ((maxVal - val) / range) * plotHeight;

    const coords = points.map((point, idx) => ({
      point,
      idx,
      x: toX(idx),
      y: toY(Number(point.net_worth_cents) || 0),
    }));

    const linePath = coords
      .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(2)} ${c.y.toFixed(2)}`)
      .join(' ');
    const baselineY = PAD_TOP + plotHeight;
    const areaPath =
      coords.length > 1
        ? `${linePath} L ${coords[coords.length - 1]!.x.toFixed(2)} ${baselineY.toFixed(2)} L ${coords[0]!.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
        : '';

    const zeroInRange = minVal < 0 && maxVal > 0;
    const zeroY = zeroInRange ? toY(0) : null;

    const midVal = (minVal + maxVal) / 2;
    const yTicks = [
      { value: maxVal, y: toY(maxVal) },
      { value: midVal, y: toY(midVal) },
      { value: minVal, y: toY(minVal) },
    ];

    const firstDate = coords[0]?.point.date ?? '';
    const lastDate = coords[coords.length - 1]?.point.date ?? '';
    const midIdx = Math.floor((coords.length - 1) / 2);
    const midDate = coords.length > 2 ? (coords[midIdx]?.point.date ?? '') : '';

    return {
      coords,
      linePath,
      areaPath,
      zeroY,
      yTicks,
      firstDate,
      midDate,
      lastDate,
      isPositive:
        (coords[coords.length - 1]?.point.net_worth_cents ?? 0) >=
        (coords[0]?.point.net_worth_cents ?? 0),
    };
  }, [points, plotHeight, plotWidth]);

  const activeCoord =
    chart && hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < chart.coords.length
      ? chart.coords[hoveredIdx]
      : chart
        ? chart.coords[chart.coords.length - 1]
        : null;

  const periodCaption = formatPeriodDeltaLabel(period, coverage, baselineDate);
  const strokeColor = chart
    ? chart.isPositive
      ? theme.palette.primary.main
      : theme.palette.error.main
    : theme.palette.primary.main;
  const gridColor = theme.palette.divider;
  const textColor = theme.palette.text.secondary;

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!chart || chart.coords.length <= 1) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * VIEW_WIDTH;
    const ratio = Math.max(0, Math.min(1, (relX - PAD_LEFT) / plotWidth));
    const idx = Math.round(ratio * (chart.coords.length - 1));
    setHoveredIdx(idx);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!chart || chart.coords.length <= 1) return;
    const current = hoveredIdx ?? chart.coords.length - 1;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setHoveredIdx(Math.max(0, current - 1));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setHoveredIdx(Math.min(chart.coords.length - 1, current + 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setHoveredIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setHoveredIdx(chart.coords.length - 1);
    }
  };

  const formatReadout = (cents: number) =>
    currency.toUpperCase() === 'USD'
      ? formatCurrency(cents)
      : `${currency.toUpperCase()} ${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  if (!chart) {
    return (
      <Box
        data-testid="wealth-net-worth-chart"
        sx={{
          border: 1,
          borderColor: 'divider',
          borderRadius: 1.5,
          p: 3,
          textAlign: 'center',
          bgcolor: 'action.hover',
        }}
      >
        <Typography variant="body2" color="text.secondary">
          No historical balance snapshots yet for {periodCaption}.
        </Typography>
      </Box>
    );
  }

  return (
    <Box data-testid="wealth-net-worth-chart" sx={{ minWidth: 0 }}>
      <Stack
        direction="row"
        spacing={1.5}
        useFlexGap
        sx={{
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          mb: 1,
          minHeight: 24,
        }}
      >
        <Stack
          direction="row"
          spacing={1.5}
          useFlexGap
          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
        >
          <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
            {activeCoord ? activeCoord.point.date : ''}
          </Typography>
          <Typography variant="caption" className="mono-value" sx={{ fontWeight: 700 }}>
            {activeCoord ? formatReadout(activeCoord.point.net_worth_cents) : ''}
          </Typography>
          {activeCoord?.point.rsu_after_tax_cents ? (
            <Typography variant="caption" color="primary.main" className="mono-value">
              +{formatCompactCurrency(activeCoord.point.rsu_after_tax_cents)} RSUs
            </Typography>
          ) : null}
          {activeCoord?.point.unpaid_tax_cents ? (
            <Typography variant="caption" color="warning.main" className="mono-value">
              −{formatCompactCurrency(activeCoord.point.unpaid_tax_cents)} Tax
            </Typography>
          ) : null}
        </Stack>
        <Typography variant="caption" color="text.secondary">
          {periodCaption}
        </Typography>
      </Stack>

      <Box
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onBlur={() => setHoveredIdx(null)}
        aria-label={`${title} interactive chart (${periodCaption}). Use left and right arrow keys to inspect daily points.`}
        sx={{
          width: '100%',
          outline: 'none',
          borderRadius: 1,
          '&:focus-visible': {
            boxShadow: `0 0 0 2px ${theme.palette.primary.main}`,
          },
        }}
      >
        <Box
          component="svg"
          xmlns="http://www.w3.org/2000/svg"
          viewBox={`0 0 ${VIEW_WIDTH} ${height}`}
          role="img"
          aria-label={`${title} showing ${points.length} point(s) over ${periodCaption}`}
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoveredIdx(null)}
          sx={{ display: 'block', width: '100%', height: 'auto', maxHeight: height + 40 }}
        >
          <title>{`${title} (${periodCaption})`}</title>
          <desc>
            {`${points.length} daily balance snapshot points from ${chart.firstDate} to ${chart.lastDate}.`}
          </desc>
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={strokeColor} stopOpacity="0.28" />
              <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {chart.yTicks.map((tick) => (
            <g key={`tick-${Math.round(tick.y)}`}>
              <line
                x1={PAD_LEFT}
                y1={tick.y}
                x2={VIEW_WIDTH - PAD_RIGHT}
                y2={tick.y}
                stroke={gridColor}
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              <text x={PAD_LEFT - 8} y={tick.y + 4} textAnchor="end" fontSize="11" fill={textColor}>
                {currency.toUpperCase() === 'USD'
                  ? formatCompactCurrency(tick.value)
                  : (tick.value / 100).toFixed(0)}
              </text>
            </g>
          ))}

          {chart.zeroY !== null ? (
            <line
              x1={PAD_LEFT}
              y1={chart.zeroY}
              x2={VIEW_WIDTH - PAD_RIGHT}
              y2={chart.zeroY}
              stroke={textColor}
              strokeWidth="1"
              strokeDasharray="4 2"
              strokeOpacity="0.6"
            />
          ) : null}

          {chart.areaPath ? <path d={chart.areaPath} fill={`url(#${gradId})`} /> : null}
          {chart.coords.length > 1 ? (
            <path
              d={chart.linePath}
              fill="none"
              stroke={strokeColor}
              strokeWidth="2.5"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}

          {activeCoord ? (
            <g>
              {chart.coords.length > 1 ? (
                <line
                  x1={activeCoord.x}
                  y1={PAD_TOP}
                  x2={activeCoord.x}
                  y2={PAD_TOP + plotHeight}
                  stroke={strokeColor}
                  strokeOpacity="0.35"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
              ) : null}
              <circle
                cx={activeCoord.x}
                cy={activeCoord.y}
                r="4.5"
                fill={theme.palette.background.paper}
                stroke={strokeColor}
                strokeWidth="2.5"
              />
            </g>
          ) : null}

          <text x={PAD_LEFT} y={height - 8} textAnchor="start" fontSize="11" fill={textColor}>
            {chart.firstDate}
          </text>
          {chart.midDate ? (
            <text
              x={PAD_LEFT + plotWidth / 2}
              y={height - 8}
              textAnchor="middle"
              fontSize="11"
              fill={textColor}
            >
              {chart.midDate}
            </text>
          ) : null}
          {chart.lastDate && chart.lastDate !== chart.firstDate ? (
            <text
              x={VIEW_WIDTH - PAD_RIGHT}
              y={height - 8}
              textAnchor="end"
              fontSize="11"
              fill={textColor}
            >
              {chart.lastDate}
            </text>
          ) : null}
        </Box>
      </Box>
    </Box>
  );
}
