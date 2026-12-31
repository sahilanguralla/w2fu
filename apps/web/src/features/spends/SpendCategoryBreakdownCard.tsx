import Box from '@mui/material/Box';
import ButtonBase from '@mui/material/ButtonBase';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import Stack from '@mui/material/Stack';
import { useTheme } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import type { SpendCategoryBreakdownItem } from '@w2fu/shared';
import React, { useMemo } from 'react';
import { formatCurrency } from '../../shared/formatters';
import { formatCompactSpend } from './spends-helpers';

export interface SpendCategoryBreakdownCardProps {
  categories: readonly SpendCategoryBreakdownItem[];
  grossSpendCents: number;
  selectedCategoryId: number | 'uncategorized' | null;
  onSelectCategory: (categoryId: number | 'uncategorized' | null) => void;
}

const DONUT_SIZE = 188;
const CENTER = DONUT_SIZE / 2;
const RADIUS = 70;
const STROKE_WIDTH = 24;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export default function SpendCategoryBreakdownCard({
  categories,
  grossSpendCents,
  selectedCategoryId,
  onSelectCategory,
}: SpendCategoryBreakdownCardProps) {
  const theme = useTheme();

  const segments = useMemo(() => {
    if (grossSpendCents <= 0 || categories.length === 0) return [];
    let cumulativeFraction = 0;
    return categories.map((item) => {
      const fraction = Math.max(0, item.total_cents / grossSpendCents);
      const dashLen = fraction * CIRCUMFERENCE;
      const dashOffset = -cumulativeFraction * CIRCUMFERENCE;
      cumulativeFraction += fraction;
      return {
        item,
        fraction,
        dashArray: `${dashLen.toFixed(2)} ${(CIRCUMFERENCE - dashLen).toFixed(2)}`,
        dashOffset: dashOffset.toFixed(2),
      };
    });
  }, [categories, grossSpendCents]);

  const maxCategoryCents = useMemo(
    () => categories.reduce((acc, c) => Math.max(acc, c.total_cents), 0),
    [categories],
  );

  const handleToggle = (catId: number | null) => {
    const target: number | 'uncategorized' = catId === null ? 'uncategorized' : catId;
    if (selectedCategoryId === target) {
      onSelectCategory(null);
    } else {
      onSelectCategory(target);
    }
  };

  return (
    <Card data-testid="spend-category-breakdown-card" sx={{ height: '100%' }}>
      <CardHeader
        title="Spend by Category"
        subheader="Click a category to filter the transaction ledger"
        action={
          selectedCategoryId !== null ? (
            <Chip
              size="small"
              color="primary"
              label="Clear filter"
              onDelete={() => onSelectCategory(null)}
              onClick={() => onSelectCategory(null)}
            />
          ) : null
        }
        sx={{ pb: 1 }}
      />
      <Divider />
      <CardContent>
        {categories.length === 0 ? (
          <Box sx={{ py: 4, textAlign: 'center' }}>
            <Typography variant="body2" color="text.secondary">
              No qualifying spending outflows recorded for this period.
            </Typography>
          </Box>
        ) : (
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            spacing={2.5}
            sx={{ alignItems: { xs: 'center', sm: 'flex-start' } }}
          >
            <Box sx={{ flexShrink: 0, width: DONUT_SIZE, height: DONUT_SIZE }}>
              <Box
                component="svg"
                viewBox={`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`}
                role="img"
                aria-label="Spending breakdown by category donut chart"
                sx={{ width: DONUT_SIZE, height: DONUT_SIZE, display: 'block' }}
              >
                <circle
                  cx={CENTER}
                  cy={CENTER}
                  r={RADIUS}
                  fill="none"
                  stroke={theme.palette.divider}
                  strokeWidth={STROKE_WIDTH}
                />
                <g transform={`rotate(-90 ${CENTER} ${CENTER})`}>
                  {segments.map(({ item, dashArray, dashOffset }) => {
                    const key = item.category_id === null ? 'uncat' : `cat-${item.category_id}`;
                    const target: number | 'uncategorized' =
                      item.category_id === null ? 'uncategorized' : item.category_id;
                    const isSelected = selectedCategoryId === target;
                    const isDimmed = selectedCategoryId !== null && !isSelected;
                    return (
                      <circle
                        key={key}
                        cx={CENTER}
                        cy={CENTER}
                        r={RADIUS}
                        fill="none"
                        stroke={item.color || theme.palette.primary.main}
                        strokeWidth={isSelected ? STROKE_WIDTH + 3 : STROKE_WIDTH}
                        strokeDasharray={dashArray}
                        strokeDashoffset={dashOffset}
                        strokeOpacity={isDimmed ? 0.35 : 0.95}
                        onClick={() => handleToggle(item.category_id)}
                      />
                    );
                  })}
                </g>
                <text
                  x={CENTER}
                  y={CENTER - 6}
                  textAnchor="middle"
                  fill={theme.palette.text.secondary}
                  fontSize={10}
                  fontWeight={600}
                >
                  GROSS SPEND
                </text>
                <text
                  x={CENTER}
                  y={CENTER + 14}
                  textAnchor="middle"
                  fill={theme.palette.text.primary}
                  fontSize={16}
                  fontWeight={700}
                >
                  {formatCompactSpend(grossSpendCents)}
                </text>
              </Box>
            </Box>

            <Stack spacing={1} sx={{ flex: 1, width: '100%', minWidth: 0 }}>
              {categories.slice(0, 10).map((item) => {
                const target: number | 'uncategorized' =
                  item.category_id === null ? 'uncategorized' : item.category_id;
                const isSelected = selectedCategoryId === target;
                const barWidthPct =
                  maxCategoryCents > 0
                    ? Math.max(3, (item.total_cents / maxCategoryCents) * 100)
                    : 0;

                return (
                  <ButtonBase
                    key={item.category_id === null ? 'uncategorized' : item.category_id}
                    onClick={() => handleToggle(item.category_id)}
                    data-testid={`spend-category-row-${item.category_id ?? 'uncategorized'}`}
                    sx={{
                      width: '100%',
                      display: 'block',
                      textAlign: 'left',
                      p: 0.75,
                      borderRadius: 1,
                      border: 1,
                      borderColor: isSelected ? 'primary.main' : 'transparent',
                      bgcolor: isSelected ? 'action.selected' : 'transparent',
                      '&:hover': { bgcolor: 'action.hover' },
                    }}
                  >
                    <Stack spacing={0.5}>
                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 1,
                        }}
                      >
                        <Stack
                          direction="row"
                          spacing={1}
                          sx={{ alignItems: 'center', minWidth: 0 }}
                        >
                          <Box
                            sx={{
                              width: 10,
                              height: 10,
                              borderRadius: '50%',
                              bgcolor: item.color || 'primary.main',
                              flexShrink: 0,
                            }}
                          />
                          <Typography variant="body2" noWrap sx={{ fontWeight: 600 }}>
                            {item.name}
                          </Typography>
                          <Typography variant="caption" color="text.secondary" noWrap>
                            ({item.tx_count})
                          </Typography>
                        </Stack>
                        <Stack
                          direction="row"
                          spacing={1}
                          sx={{ alignItems: 'center', flexShrink: 0 }}
                        >
                          <Typography
                            variant="body2"
                            className="mono-value"
                            sx={{ fontWeight: 600 }}
                          >
                            {formatCurrency(item.total_cents)}
                          </Typography>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            className="mono-value"
                            sx={{ minWidth: 42, textAlign: 'right' }}
                          >
                            {item.pct.toFixed(1)}%
                          </Typography>
                        </Stack>
                      </Box>
                      <Box
                        sx={{
                          width: '100%',
                          height: 6,
                          borderRadius: 1,
                          bgcolor: 'action.hover',
                          overflow: 'hidden',
                        }}
                      >
                        <Box
                          sx={{
                            width: `${barWidthPct.toFixed(1)}%`,
                            height: '100%',
                            borderRadius: 1,
                            bgcolor: item.color || 'primary.main',
                          }}
                        />
                      </Box>
                    </Stack>
                  </ButtonBase>
                );
              })}
            </Stack>
          </Stack>
        )}
      </CardContent>
    </Card>
  );
}
