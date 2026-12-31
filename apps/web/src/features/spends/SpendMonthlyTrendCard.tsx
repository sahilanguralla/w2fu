import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Divider from '@mui/material/Divider';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import { useTheme } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import type { SpendMonthlyTrendPoint } from '@w2fu/shared';
import React, { useMemo, useState } from 'react';
import { formatCurrency } from '../../shared/formatters';
import { formatCompactSpend } from './spends-helpers';

export interface SpendMonthlyTrendCardProps {
  points: readonly SpendMonthlyTrendPoint[];
}

const CHART_W = 540;
const CHART_H = 232;
const PAD_LEFT = 54;
const PAD_RIGHT = 14;
const PAD_TOP = 16;
const PAD_BOTTOM = 30;

export default function SpendMonthlyTrendCard({ points }: SpendMonthlyTrendCardProps) {
  const theme = useTheme();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const legend = useMemo(() => {
    const seen = new Map<string, { name: string; color: string }>();
    for (const pt of points) {
      for (const s of pt.slices ?? []) {
        if (!seen.has(s.name)) {
          seen.set(s.name, { name: s.name, color: s.color });
        }
      }
    }
    return Array.from(seen.values());
  }, [points]);

  const chart = useMemo(() => {
    if (points.length === 0) return null;
    const plotW = CHART_W - PAD_LEFT - PAD_RIGHT;
    const plotH = CHART_H - PAD_TOP - PAD_BOTTOM;
    const maxTotal = Math.max(
      10_000,
      Math.ceil(points.reduce((m, p) => Math.max(m, p.total_cents), 0) * 1.12),
    );
    const yAt = (val: number) => PAD_TOP + plotH - (val / maxTotal) * plotH;
    const slotW = plotW / Math.max(1, points.length);
    const barW = Math.min(44, Math.max(14, slotW * 0.62));
    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
      val: maxTotal * frac,
      y: yAt(maxTotal * frac),
    }));

    const bars = points.map((pt, idx) => {
      const centerX = PAD_LEFT + slotW * idx + slotW / 2;
      const x = centerX - barW / 2;
      let runningCents = 0;
      const rects = (pt.slices ?? []).map((s) => {
        const bottomY = yAt(runningCents);
        runningCents += s.total_cents;
        const topY = yAt(runningCents);
        return {
          name: s.name,
          color: s.color,
          totalCents: s.total_cents,
          x,
          y: topY,
          width: barW,
          height: Math.max(1, bottomY - topY),
        };
      });
      return { pt, idx, centerX, rects };
    });

    return { yTicks, bars };
  }, [points]);

  const activeIndex =
    hoverIdx !== null && hoverIdx < points.length ? hoverIdx : Math.max(0, points.length - 1);
  const activePoint = points[activeIndex] ?? null;

  return (
    <Card data-testid="spend-monthly-trend-card" sx={{ height: '100%' }}>
      <CardHeader
        title="Monthly Spend Trend"
        subheader="Stacked gross outflows across top categories"
        sx={{ pb: 1 }}
      />
      <Divider />
      <CardContent>
        {!chart || points.length === 0 ? (
          <Box sx={{ py: 4, textAlign: 'center' }}>
            <Typography variant="body2" color="text.secondary">
              No monthly spending history available yet.
            </Typography>
          </Box>
        ) : (
          <Stack spacing={1.5}>
            <Stack
              direction="row"
              spacing={1.5}
              useFlexGap
              sx={{ flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}
            >
              <Stack direction="row" spacing={1.25} useFlexGap sx={{ flexWrap: 'wrap' }}>
                {legend.map((entry) => (
                  <Stack
                    key={entry.name}
                    direction="row"
                    spacing={0.5}
                    sx={{ alignItems: 'center' }}
                  >
                    <Box
                      sx={{
                        width: 9,
                        height: 9,
                        borderRadius: 0.5,
                        bgcolor: entry.color || 'primary.main',
                      }}
                    />
                    <Typography variant="caption" color="text.secondary">
                      {entry.name}
                    </Typography>
                  </Stack>
                ))}
              </Stack>

              {activePoint ? (
                <Paper variant="outlined" sx={{ px: 1.25, py: 0.5 }}>
                  <Typography variant="caption" className="mono-value" color="text.secondary">
                    <strong>{activePoint.label}:</strong> {formatCurrency(activePoint.total_cents)}
                    {activePoint.slices.length > 0
                      ? ` (${activePoint.slices
                          .slice(0, 2)
                          .map((s) => `${s.name}: ${formatCompactSpend(s.total_cents)}`)
                          .join(' · ')})`
                      : ''}
                  </Typography>
                </Paper>
              ) : null}
            </Stack>

            <Box sx={{ width: '100%', overflowX: 'auto' }}>
              <Box
                component="svg"
                viewBox={`0 0 ${CHART_W} ${CHART_H}`}
                role="img"
                aria-label="Monthly stacked spending bar chart"
                sx={{ width: '100%', minWidth: 340, height: 'auto', display: 'block' }}
              >
                {chart.yTicks.map((tick) => (
                  <g key={tick.val}>
                    <line
                      x1={PAD_LEFT}
                      x2={CHART_W - PAD_RIGHT}
                      y1={tick.y}
                      y2={tick.y}
                      stroke={theme.palette.divider}
                      strokeDasharray={tick.val === 0 ? undefined : '3 3'}
                    />
                    <text
                      x={PAD_LEFT - 6}
                      y={tick.y + 4}
                      textAnchor="end"
                      fill={theme.palette.text.secondary}
                      fontSize={10}
                    >
                      {formatCompactSpend(tick.val)}
                    </text>
                  </g>
                ))}

                {chart.bars.map(({ pt, idx, centerX, rects }) => {
                  const isActive = idx === activeIndex;
                  return (
                    <g
                      key={pt.month}
                      onMouseEnter={() => setHoverIdx(idx)}
                      onFocus={() => setHoverIdx(idx)}
                      tabIndex={0}
                    >
                      {rects.map((r) => (
                        <rect
                          key={`${pt.month}-${r.name}`}
                          x={r.x}
                          y={r.y}
                          width={r.width}
                          height={r.height}
                          rx={1.5}
                          fill={r.color || theme.palette.primary.main}
                          fillOpacity={isActive ? 1 : 0.8}
                        />
                      ))}
                      <text
                        x={centerX}
                        y={CHART_H - 8}
                        textAnchor="middle"
                        fill={isActive ? theme.palette.text.primary : theme.palette.text.secondary}
                        fontSize={10}
                        fontWeight={isActive ? 700 : 400}
                      >
                        {pt.label}
                      </text>
                    </g>
                  );
                })}
              </Box>
            </Box>
          </Stack>
        )}
      </CardContent>
    </Card>
  );
}
