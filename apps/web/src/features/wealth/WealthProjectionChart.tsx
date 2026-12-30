import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import { useTheme } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import type { WealthProjectionYearPoint } from '@w2fu/shared';
import React, { useMemo, useState } from 'react';
import { formatCurrency } from '../../shared/formatters';
import { formatCompactCurrency } from './wealth-helpers';

export interface WealthProjectionChartProps {
  points: readonly WealthProjectionYearPoint[];
  viewMode: 'stacked' | 'accessible';
  height?: number;
}

const CHART_WIDTH = 680;
const PAD_LEFT = 64;
const PAD_RIGHT = 24;
const PAD_TOP = 18;
const PAD_BOTTOM = 34;

export default function WealthProjectionChart({
  points,
  viewMode,
  height = 260,
}: WealthProjectionChartProps) {
  const theme = useTheme();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const geometry = useMemo(() => {
    if (points.length === 0) return null;
    const plotW = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
    const plotH = height - PAD_TOP - PAD_BOTTOM;

    const accTop = points.map((p) => Math.max(0, p.accessible_end_cents));
    const retTop = points.map((p, i) => accTop[i]! + Math.max(0, p.retirement_long_term_end_cents));
    const rsuTop = points.map(
      (p, i) => retTop[i]! + Math.max(0, p.remaining_unvested_rsu_after_tax_cents),
    );
    const signedTotal = points.map((p) =>
      viewMode === 'accessible' ? p.accessible_end_cents : p.total_end_cents,
    );

    const candidateMax =
      viewMode === 'accessible'
        ? Math.max(...accTop, ...signedTotal, 100_000)
        : Math.max(...rsuTop, ...retTop, ...signedTotal, 100_000);
    const maxVal = Math.max(100_000, Math.ceil(candidateMax * 1.1));
    const minVal = Math.min(0, ...signedTotal);
    const range = Math.max(1, maxVal - minVal);

    const xAt = (idx: number) =>
      points.length === 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (idx / (points.length - 1)) * plotW;
    const yAt = (val: number) => PAD_TOP + plotH - ((val - minVal) / range) * plotH;

    const buildPolygon = (topVals: readonly number[], botVals: readonly number[]): string => {
      const upper = topVals.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`);
      const lower = [...botVals].reverse().map((v, revIdx) => {
        const idx = botVals.length - 1 - revIdx;
        return `${xAt(idx).toFixed(1)},${yAt(v).toFixed(1)}`;
      });
      return [...upper, ...lower].join(' ');
    };

    const buildPath = (vals: readonly number[]): string =>
      vals
        .map((v, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(v).toFixed(1)}`)
        .join(' ');

    const zeros = points.map(() => 0);
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => {
      const val = minVal + range * frac;
      return { val, y: yAt(val) };
    });

    const hasNegativeBucket = points.some(
      (p) =>
        p.accessible_end_cents < 0 ||
        (viewMode === 'stacked' && p.retirement_long_term_end_cents < 0),
    );

    return {
      xAt,
      yAt,
      yTicks,
      accPoly: buildPolygon(accTop, zeros),
      accPath: buildPath(accTop),
      retPoly: buildPolygon(retTop, accTop),
      retPath: buildPath(retTop),
      rsuPoly: buildPolygon(rsuTop, retTop),
      rsuPath: buildPath(rsuTop),
      signedTotalPath: buildPath(signedTotal),
      accTop,
      retTop,
      rsuTop,
      signedTotal,
      hasNegativeBucket,
    };
  }, [height, points, viewMode]);

  if (!geometry || points.length === 0) {
    return (
      <Box
        sx={{
          border: 1,
          borderColor: 'divider',
          borderRadius: 1.5,
          p: 3,
          textAlign: 'center',
        }}
      >
        <Typography variant="body2" color="text.secondary">
          No projection points available.
        </Typography>
      </Box>
    );
  }

  const activeIndex = hoverIdx !== null && hoverIdx < points.length ? hoverIdx : points.length - 1;
  const activePoint = points[activeIndex]!;

  return (
    <Stack spacing={1.25} data-testid="wealth-projection-chart">
      <Stack
        direction="row"
        spacing={2}
        useFlexGap
        sx={{ flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}
      >
        <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
            <Box
              sx={{
                width: 10,
                height: 10,
                borderRadius: 0.5,
                bgcolor: 'primary.main',
              }}
            />
            <Typography variant="caption" color="text.secondary">
              Readily Accessible
            </Typography>
          </Stack>
          {viewMode === 'stacked' ? (
            <>
              <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                <Box
                  sx={{
                    width: 10,
                    height: 10,
                    borderRadius: 0.5,
                    bgcolor: 'secondary.main',
                  }}
                />
                <Typography variant="caption" color="text.secondary">
                  Retirement &amp; Long-Term
                </Typography>
              </Stack>
              <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                <Box
                  sx={{
                    width: 10,
                    height: 10,
                    borderRadius: 0.5,
                    bgcolor: 'warning.main',
                  }}
                />
                <Typography variant="caption" color="text.secondary">
                  Remaining Unvested RSUs (After-Tax)
                </Typography>
              </Stack>
            </>
          ) : null}
        </Stack>

        <Paper variant="outlined" sx={{ px: 1.25, py: 0.5 }}>
          <Typography variant="caption" className="mono-value" color="text.secondary">
            <strong>{activePoint.label}:</strong>{' '}
            {viewMode === 'accessible'
              ? `Accessible ${formatCurrency(activePoint.accessible_end_cents)}`
              : `Owned ${formatCurrency(activePoint.total_end_cents)} (Accessible ${formatCompactCurrency(activePoint.accessible_end_cents)} · Ret ${formatCompactCurrency(activePoint.retirement_long_term_end_cents)} · Unvested ${formatCompactCurrency(activePoint.remaining_unvested_rsu_after_tax_cents)})`}
          </Typography>
        </Paper>
      </Stack>

      <Box sx={{ width: '100%', overflowX: 'auto' }}>
        <Box
          component="svg"
          viewBox={`0 0 ${CHART_WIDTH} ${height}`}
          role="img"
          aria-label="4-year household wealth projection chart"
          sx={{ width: '100%', minWidth: 420, height: 'auto', display: 'block' }}
        >
          {geometry.yTicks.map((tick) => (
            <g key={tick.val}>
              <line
                x1={PAD_LEFT}
                x2={CHART_WIDTH - PAD_RIGHT}
                y1={tick.y}
                y2={tick.y}
                stroke={theme.palette.divider}
                strokeDasharray={tick.val === 0 ? undefined : '3 3'}
              />
              <text
                x={PAD_LEFT - 8}
                y={tick.y + 4}
                textAnchor="end"
                fill={theme.palette.text.secondary}
                fontSize={11}
              >
                {formatCompactCurrency(tick.val)}
              </text>
            </g>
          ))}

          {viewMode === 'stacked' ? (
            <>
              <polygon
                points={geometry.rsuPoly}
                fill={theme.palette.warning.main}
                fillOpacity={0.2}
              />
              <path
                d={geometry.rsuPath}
                fill="none"
                stroke={theme.palette.warning.main}
                strokeWidth={1.75}
                strokeDasharray="4 3"
              />
              <polygon
                points={geometry.retPoly}
                fill={theme.palette.secondary.main}
                fillOpacity={0.24}
              />
              <path
                d={geometry.retPath}
                fill="none"
                stroke={theme.palette.secondary.main}
                strokeWidth={2.25}
              />
            </>
          ) : null}

          <polygon points={geometry.accPoly} fill={theme.palette.primary.main} fillOpacity={0.28} />
          <path
            d={geometry.accPath}
            fill="none"
            stroke={theme.palette.primary.main}
            strokeWidth={2.5}
          />

          {geometry.hasNegativeBucket ? (
            <path
              d={geometry.signedTotalPath}
              fill="none"
              stroke={theme.palette.error.main}
              strokeWidth={2}
              strokeDasharray="5 3"
            />
          ) : null}

          {points.map((pt, idx) => {
            const cx = geometry.xAt(idx);
            const markerVal =
              viewMode === 'accessible' ? geometry.accTop[idx]! : geometry.retTop[idx]!;
            const cy = geometry.yAt(markerVal);
            const isActive = idx === activeIndex;
            return (
              <g
                key={pt.year_index}
                onMouseEnter={() => setHoverIdx(idx)}
                onFocus={() => setHoverIdx(idx)}
                tabIndex={0}
              >
                <line
                  x1={cx}
                  x2={cx}
                  y1={PAD_TOP}
                  y2={height - PAD_BOTTOM}
                  stroke={isActive ? theme.palette.primary.main : 'transparent'}
                  strokeOpacity={0.25}
                  strokeWidth={1.5}
                />
                <circle
                  cx={cx}
                  cy={cy}
                  r={isActive ? 5 : 3.5}
                  fill={
                    viewMode === 'accessible'
                      ? theme.palette.primary.main
                      : theme.palette.secondary.main
                  }
                />
                <text
                  x={cx}
                  y={height - 10}
                  textAnchor="middle"
                  fill={theme.palette.text.secondary}
                  fontSize={11}
                >
                  {pt.label}
                </text>
              </g>
            );
          })}
        </Box>
      </Box>
    </Stack>
  );
}
