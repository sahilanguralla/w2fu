import RefreshIcon from '@mui/icons-material/Refresh';
import RuleIcon from '@mui/icons-material/Rule';
import SyncIcon from '@mui/icons-material/Sync';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import FormControlLabel from '@mui/material/FormControlLabel';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import type {
  SpendCategoryRecord,
  SpendOverviewResponse,
  SpendPeriod,
  SpendTransactionsResponse,
  WealthOwnerScope,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useState } from 'react';
import {
  getErrorMessage,
  getSpendCategories,
  getSpendsOverview,
  getSpendsTransactions,
  isUnauthorizedError,
  type OwnerLabels,
  syncActualBudgetRules,
} from '../../api/client';
import { KpiCard, SectionHeader } from '../../shared/components/UiPrimitives';
import { formatCurrency, formatTimestamp } from '../../shared/formatters';
import SpendCategoryBreakdownCard from './SpendCategoryBreakdownCard';
import SpendMonthlyTrendCard from './SpendMonthlyTrendCard';
import SpendRulesDrawer from './SpendRulesDrawer';
import { SPEND_PERIOD_OPTIONS } from './spends-helpers';
import SpendsLedgerCard from './SpendsLedgerCard';

export interface SpendsViewProps {
  ownerLabels: OwnerLabels;
  onNavigateIntegrations: () => void;
  onUnauthorized?: () => void;
}

export default function SpendsView({
  ownerLabels,
  onNavigateIntegrations,
  onUnauthorized,
}: SpendsViewProps) {
  const [owner, setOwner] = useState<WealthOwnerScope>('overall');
  const [includeHalfJoint, setIncludeHalfJoint] = useState(false);
  const [period, setPeriod] = useState<SpendPeriod>('3M');
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | 'uncategorized' | null>(
    null,
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(50);

  const [overview, setOverview] = useState<SpendOverviewResponse | null>(null);
  const [txData, setTxData] = useState<SpendTransactionsResponse | null>(null);
  const [categories, setCategories] = useState<SpendCategoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [txLoading, setTxLoading] = useState(false);
  const [syncingActual, setSyncingActual] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(
    null,
  );

  const loadOverviewAndCategories = useCallback(async () => {
    setLoading(true);
    try {
      const [ov, cats] = await Promise.all([
        getSpendsOverview({
          owner,
          include_half_joint: includeHalfJoint,
          period,
        }),
        getSpendCategories(),
      ]);
      setOverview(ov);
      setCategories(Array.isArray(cats?.categories) ? cats.categories : []);
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to load spending overview.'),
      });
    } finally {
      setLoading(false);
    }
  }, [owner, includeHalfJoint, period, onUnauthorized]);

  const loadTransactions = useCallback(async () => {
    setTxLoading(true);
    try {
      const res = await getSpendsTransactions({
        owner,
        include_half_joint: includeHalfJoint,
        period,
        category_id: selectedCategoryId,
        q: searchQuery,
        limit: rowsPerPage,
        offset: page * rowsPerPage,
      });
      setTxData(res);
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to load spending transactions.'),
      });
    } finally {
      setTxLoading(false);
    }
  }, [
    owner,
    includeHalfJoint,
    period,
    selectedCategoryId,
    searchQuery,
    rowsPerPage,
    page,
    onUnauthorized,
  ]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      getSpendsOverview({
        owner,
        include_half_joint: includeHalfJoint,
        period,
      }),
      getSpendCategories(),
    ])
      .then(([ov, cats]) => {
        if (cancelled) return;
        setOverview(ov);
        setCategories(Array.isArray(cats?.categories) ? cats.categories : []);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isUnauthorizedError(err)) {
          onUnauthorized?.();
          return;
        }
        setBanner({
          type: 'error',
          text: getErrorMessage(err, 'Failed to load spending overview.'),
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [owner, includeHalfJoint, period, onUnauthorized]);

  useEffect(() => {
    let cancelled = false;
    getSpendsTransactions({
      owner,
      include_half_joint: includeHalfJoint,
      period,
      category_id: selectedCategoryId,
      q: searchQuery,
      limit: rowsPerPage,
      offset: page * rowsPerPage,
    })
      .then((res) => {
        if (!cancelled) setTxData(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isUnauthorizedError(err)) {
          onUnauthorized?.();
          return;
        }
        setBanner({
          type: 'error',
          text: getErrorMessage(err, 'Failed to load spending transactions.'),
        });
      })
      .finally(() => {
        if (!cancelled) setTxLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    owner,
    includeHalfJoint,
    period,
    selectedCategoryId,
    searchQuery,
    rowsPerPage,
    page,
    onUnauthorized,
  ]);

  const reloadAll = useCallback(
    async (message?: string) => {
      if (message) {
        setBanner({ type: 'success', text: message });
      }
      await Promise.all([loadOverviewAndCategories(), loadTransactions()]);
    },
    [loadOverviewAndCategories, loadTransactions],
  );

  const handleSyncActual = async () => {
    setSyncingActual(true);
    setBanner(null);
    try {
      const res = await syncActualBudgetRules();
      await reloadAll(
        `Synced Actual Budget: ${res.categories_synced} categories, ${res.rules_synced} rules, ${res.recategorized.updated_count} transaction(s) updated.`,
      );
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to sync Actual Budget rules.'),
      });
    } finally {
      setSyncingActual(false);
    }
  };

  const actualConn = overview?.actual_connection ?? null;
  const totalSpendHint = overview
    ? (overview.refund_offset_cents ?? 0) > 0
      ? `Gross ${formatCurrency(overview.gross_spend_cents ?? 0)} − ${formatCurrency(overview.refund_offset_cents)} card refunds`
      : typeof overview.delta_pct === 'number'
        ? `${overview.delta_pct >= 0 ? '+' : ''}${overview.delta_pct.toFixed(1)}% vs prior period`
        : `${overview.window_start ?? ''} to ${overview.window_end ?? ''}`
    : '';

  const showHalfJointToggle = owner === 'user' || owner === 'spouse';

  return (
    <Stack spacing={2.5} data-testid="spends-view">
      <SectionHeader
        kicker="Household Spending"
        title="Spends"
        subtitle="Categorized spending outflows using your Actual Budget rules, SimpleFIN MCC codes, and custom rules"
        action={
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ flexWrap: 'wrap', alignItems: 'center' }}
          >
            {actualConn ? (
              <Chip
                size="small"
                color={actualConn.status === 'active' ? 'success' : 'warning'}
                variant="outlined"
                label={`Actual Rules: ${actualConn.rules_synced_count} active · ${formatTimestamp(actualConn.last_synced_at)}`}
                onClick={() => setDrawerOpen(true)}
                data-testid="spends-actual-status-chip"
              />
            ) : (
              <Chip
                size="small"
                variant="outlined"
                label="Connect Actual Budget"
                onClick={onNavigateIntegrations}
                data-testid="spends-connect-actual-chip"
              />
            )}
            {actualConn ? (
              <Button
                type="button"
                variant="outlined"
                size="small"
                startIcon={<SyncIcon />}
                disabled={syncingActual}
                data-testid="spends-sync-actual-btn"
                onClick={() => {
                  void handleSyncActual();
                }}
              >
                {syncingActual ? 'Syncing...' : 'Sync Actual Rules'}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="contained"
              size="small"
              startIcon={<RuleIcon />}
              data-testid="spends-rules-drawer-btn"
              onClick={() => setDrawerOpen(true)}
            >
              Rules &amp; Categories
            </Button>
          </Stack>
        }
      />

      {banner ? (
        <Alert severity={banner.type} onClose={() => setBanner(null)} role="status">
          {banner.text}
        </Alert>
      ) : null}

      {/* Controls Bar */}
      <Paper variant="outlined" sx={{ p: 1.5 }}>
        <Stack
          direction={{ xs: 'column', md: 'row' }}
          spacing={1.5}
          sx={{ alignItems: { md: 'center' }, justifyContent: 'space-between' }}
        >
          <Stack
            direction="row"
            spacing={1.5}
            useFlexGap
            sx={{ flexWrap: 'wrap', alignItems: 'center' }}
          >
            <ToggleButtonGroup
              size="small"
              exclusive
              value={owner}
              aria-label="Spending owner scope"
              onChange={(_e, next: WealthOwnerScope | null) => {
                if (next) {
                  setOwner(next);
                  setPage(0);
                }
              }}
            >
              <ToggleButton value="overall">Overall</ToggleButton>
              <ToggleButton value="user">{ownerLabels.user || 'Primary'}</ToggleButton>
              <ToggleButton value="spouse">{ownerLabels.spouse || 'Spouse'}</ToggleButton>
              <ToggleButton value="joint">{ownerLabels.joint || 'Joint'}</ToggleButton>
            </ToggleButtonGroup>

            {showHalfJointToggle ? (
              <FormControlLabel
                control={
                  <Switch
                    size="small"
                    checked={includeHalfJoint}
                    onChange={(e) => {
                      setIncludeHalfJoint(e.target.checked);
                      setPage(0);
                    }}
                  />
                }
                label={<Typography variant="caption">+50% Joint</Typography>}
                sx={{ ml: 0.5 }}
              />
            ) : null}
          </Stack>

          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <ToggleButtonGroup
              size="small"
              exclusive
              value={period}
              aria-label="Spending timeframe"
              onChange={(_e, next: SpendPeriod | null) => {
                if (next) {
                  setPeriod(next);
                  setPage(0);
                }
              }}
            >
              {SPEND_PERIOD_OPTIONS.map((opt) => (
                <ToggleButton key={opt.value} value={opt.value}>
                  {opt.label}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            <Button
              type="button"
              size="small"
              variant="text"
              startIcon={<RefreshIcon />}
              disabled={loading}
              onClick={() => {
                void reloadAll();
              }}
            >
              Refresh
            </Button>
          </Stack>
        </Stack>
      </Paper>

      {loading && !overview ? (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 4 }}>
          <CircularProgress size={20} />
          <Typography variant="body2" color="text.secondary">
            Loading categorized spending...
          </Typography>
        </Box>
      ) : (
        <>
          {/* 4-Card KPI Strip */}
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', lg: 'repeat(4, 1fr)' },
              gap: 2,
            }}
          >
            <KpiCard
              label={`Total Spend (${period})`}
              value={formatCurrency(overview?.total_spend_cents ?? 0)}
              hint={totalSpendHint}
              highlight
              testId="spends-kpi-total"
            />
            <KpiCard
              label="Monthly Average"
              value={formatCurrency(overview?.monthly_avg_cents ?? 0)}
              hint={
                overview && overview.observed_days > 0
                  ? `${overview.transaction_count} outflows · ${overview.excluded_count} transfers/non-spend excluded`
                  : 'No outflows in window'
              }
              testId="spends-kpi-monthly-avg"
            />
            <KpiCard
              label="Top Category"
              value={overview?.top_category ? overview.top_category.name : '—'}
              hint={
                overview?.top_category
                  ? `${formatCurrency(overview.top_category.total_cents)} (${overview.top_category.pct.toFixed(1)}%)`
                  : 'No categorized spending yet'
              }
              testId="spends-kpi-top-category"
            />
            <Box
              onClick={() => {
                if ((overview?.uncategorized_count ?? 0) > 0) {
                  setSelectedCategoryId((prev) =>
                    prev === 'uncategorized' ? null : 'uncategorized',
                  );
                  setPage(0);
                }
              }}
              sx={{ cursor: (overview?.uncategorized_count ?? 0) > 0 ? 'pointer' : 'default' }}
            >
              <KpiCard
                label="Categorization Coverage"
                value={`${(overview?.coverage_pct ?? 100).toFixed(0)}%`}
                hint={
                  (overview?.uncategorized_count ?? 0) > 0
                    ? `${overview?.uncategorized_count} uncategorized — click to review`
                    : `${overview?.categorized_count ?? 0} of ${overview?.transaction_count ?? 0} categorized`
                }
                valueColor={(overview?.uncategorized_count ?? 0) > 0 ? 'warning' : 'success'}
                testId="spends-kpi-coverage"
              />
            </Box>
          </Box>

          {/* 2-Column Visual Analytics Row */}
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', lg: '1.15fr 1fr' },
              gap: 2,
            }}
          >
            <SpendCategoryBreakdownCard
              categories={overview?.by_category ?? []}
              grossSpendCents={overview?.gross_spend_cents ?? 0}
              selectedCategoryId={selectedCategoryId}
              onSelectCategory={(catId) => {
                setSelectedCategoryId(catId);
                setPage(0);
              }}
            />
            <SpendMonthlyTrendCard points={overview?.monthly_trend ?? []} />
          </Box>

          {/* Categorized Transaction Ledger */}
          <SpendsLedgerCard
            transactions={txData?.transactions ?? []}
            totalCount={txData?.total_count ?? 0}
            categories={categories}
            selectedCategoryId={selectedCategoryId}
            searchQuery={searchQuery}
            page={page}
            rowsPerPage={rowsPerPage}
            loading={txLoading}
            onSelectCategory={(catId) => {
              setSelectedCategoryId(catId);
              setPage(0);
            }}
            onSearchChange={(q) => {
              setSearchQuery(q);
              setPage(0);
            }}
            onPageChange={setPage}
            onRowsPerPageChange={(nextRows) => {
              setRowsPerPage(nextRows);
              setPage(0);
            }}
            onMutated={reloadAll}
          />
        </>
      )}

      <SpendRulesDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onNavigateIntegrations={onNavigateIntegrations}
        onRulesChanged={reloadAll}
      />
    </Stack>
  );
}
