import AccountBalanceIcon from '@mui/icons-material/AccountBalance';
import AddIcon from '@mui/icons-material/Add';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import HistoryIcon from '@mui/icons-material/History';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import ShowChartIcon from '@mui/icons-material/ShowChart';
import SyncIcon from '@mui/icons-material/Sync';
import TrendingDownIcon from '@mui/icons-material/TrendingDown';
import TrendingUpIcon from '@mui/icons-material/TrendingUp';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardActionArea from '@mui/material/CardActionArea';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import type {
  OwnerRole,
  SourcePriority,
  WealthHoldingsResponse,
  WealthOverviewResponse,
  WealthOwnerScope,
  WealthPeriod,
  WealthTransactionsResponse,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getErrorMessage,
  getWealthHoldings,
  getWealthOverview,
  getWealthTransactions,
  isUnauthorizedError,
  type OwnerLabels,
  triggerWealthSync,
  updateWealthAccountSettings,
  type WealthHoldingsSort,
} from '../../api/client';
import { formatCurrency, formatTimestamp } from '../../shared/formatters';
import AccountBalanceHistoryModal, { type AccountModalTab } from './AccountBalanceHistoryModal';
import AccountsTreeRail from './AccountsTreeRail';
import HoldingsTableCard from './HoldingsTableCard';
import ManualAccountModal from './ManualAccountModal';
import NetWorthTrendChart from './NetWorthTrendChart';
import TransactionsCashFlowCard from './TransactionsCashFlowCard';
import {
  formatAccountSubtypeLabel,
  formatDeltaPercent,
  formatNativeOrUsd,
  formatPeriodDeltaLabel,
  formatSourceBadge,
  formatTaxWrapperLabel,
  isInvestmentAccount,
  isUsdCurrency,
  resolveAllAccountsSummary,
} from './wealth-helpers';

export interface WealthViewProps {
  selectedAccountId: number | null;
  onSelectAccount: (id: number | null) => void;
  ownerLabels: OwnerLabels;
  onNavigateIntegrations: () => void;
  onUnauthorized?: () => void;
}

interface BannerState {
  type: 'error' | 'success' | 'warning' | 'info';
  text: string;
}

const PERIOD_OPTIONS: WealthPeriod[] = ['1D', '1W', '1M', '1Y'];
const TX_PAGE_SIZE = 50;

const WRAPPER_BAR_COLORS = [
  'primary.main',
  'secondary.main',
  'success.main',
  'warning.main',
  'info.main',
  'text.secondary',
];

function getDeltaColor(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return 'text.secondary';
  if (cents > 0) return 'success.main';
  if (cents < 0) return 'error.main';
  return 'text.secondary';
}

export default function WealthView({
  selectedAccountId,
  onSelectAccount,
  ownerLabels,
  onNavigateIntegrations,
  onUnauthorized,
}: WealthViewProps) {
  const [owner, setOwner] = useState<WealthOwnerScope>('overall');
  const [includeHalfJoint, setIncludeHalfJoint] = useState(false);
  const [period, setPeriod] = useState<WealthPeriod>('1M');
  const [includeRsu, setIncludeRsu] = useState(false);
  const [includeTax, setIncludeTax] = useState(false);

  const [overview, setOverview] = useState<WealthOverviewResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  const [holdingsSort, setHoldingsSort] = useState<WealthHoldingsSort>('value');
  const [holdings, setHoldings] = useState<WealthHoldingsResponse | null>(null);
  const [loadingHoldings, setLoadingHoldings] = useState(true);
  const [holdingsError, setHoldingsError] = useState<string | null>(null);

  const [txSearch, setTxSearch] = useState('');
  const [includeTradesAndTransfers, setIncludeTradesAndTransfers] = useState(false);
  const [txPage, setTxPage] = useState(0);
  const [transactions, setTransactions] = useState<WealthTransactionsResponse | null>(null);
  const [loadingTx, setLoadingTx] = useState(true);
  const [txError, setTxError] = useState<string | null>(null);

  const [syncing, setSyncing] = useState(false);
  const [switchingSource, setSwitchingSource] = useState(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [showManualModal, setShowManualModal] = useState(false);
  const [accountModalTab, setAccountModalTab] = useState<AccountModalTab | null>(null);

  const overviewReqRef = useRef(0);
  const holdingsReqRef = useRef(0);
  const txReqRef = useRef(0);

  const loadOverview = useCallback(async () => {
    const reqId = ++overviewReqRef.current;
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      const res = await getWealthOverview({
        owner,
        include_half_joint: includeHalfJoint,
        period,
        include_rsu: includeRsu,
        include_tax: includeTax,
        account_id: selectedAccountId,
      });
      if (reqId !== overviewReqRef.current) return;
      setOverview(res);
    } catch (err: unknown) {
      if (reqId !== overviewReqRef.current) return;
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setOverviewError(getErrorMessage(err, 'Failed to load wealth overview.'));
    } finally {
      if (reqId === overviewReqRef.current) {
        setLoadingOverview(false);
      }
    }
  }, [includeHalfJoint, includeRsu, includeTax, onUnauthorized, owner, period, selectedAccountId]);

  const loadHoldings = useCallback(async () => {
    const reqId = ++holdingsReqRef.current;
    setLoadingHoldings(true);
    setHoldingsError(null);
    try {
      const res = await getWealthHoldings({
        owner,
        include_half_joint: includeHalfJoint,
        period,
        account_id: selectedAccountId,
        sort: holdingsSort,
      });
      if (reqId !== holdingsReqRef.current) return;
      setHoldings(res);
    } catch (err: unknown) {
      if (reqId !== holdingsReqRef.current) return;
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setHoldingsError(getErrorMessage(err, 'Failed to load holdings.'));
    } finally {
      if (reqId === holdingsReqRef.current) {
        setLoadingHoldings(false);
      }
    }
  }, [holdingsSort, includeHalfJoint, onUnauthorized, owner, period, selectedAccountId]);

  const loadTransactions = useCallback(async () => {
    const reqId = ++txReqRef.current;
    setLoadingTx(true);
    setTxError(null);
    try {
      const res = await getWealthTransactions({
        owner,
        include_half_joint: includeHalfJoint,
        period,
        account_id: selectedAccountId,
        q: txSearch.trim() || undefined,
        include_transfers: includeTradesAndTransfers,
        include_trades: includeTradesAndTransfers,
        limit: TX_PAGE_SIZE,
        offset: txPage * TX_PAGE_SIZE,
      });
      if (reqId !== txReqRef.current) return;
      setTransactions(res);
    } catch (err: unknown) {
      if (reqId !== txReqRef.current) return;
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setTxError(getErrorMessage(err, 'Failed to load transactions.'));
    } finally {
      if (reqId === txReqRef.current) {
        setLoadingTx(false);
      }
    }
  }, [
    includeHalfJoint,
    includeTradesAndTransfers,
    onUnauthorized,
    owner,
    period,
    selectedAccountId,
    txPage,
    txSearch,
  ]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadOverview();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadOverview]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadHoldings();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadHoldings]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadTransactions();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadTransactions]);

  const refreshAll = useCallback(async () => {
    await Promise.all([loadOverview(), loadHoldings(), loadTransactions()]);
  }, [loadHoldings, loadOverview, loadTransactions]);

  const handleSwitchAccountSource = async (
    accountId: number,
    accountLabel: string,
    nextPriority: SourcePriority,
  ) => {
    setSwitchingSource(true);
    setBanner(null);
    try {
      await updateWealthAccountSettings(accountId, {
        balance_source_priority: nextPriority,
        holdings_source_priority: nextPriority,
        transactions_source_priority: nextPriority,
      });
      await refreshAll();
      const sourceLabel =
        nextPriority === 'snaptrade_first'
          ? 'SnapTrade'
          : nextPriority === 'simplefin_first'
            ? 'SimpleFIN'
            : 'Manual';
      setBanner({
        type: 'success',
        text: `Switched active source for "${accountLabel}" to ${sourceLabel}.`,
      });
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to switch account source.'),
      });
    } finally {
      setSwitchingSource(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncing(true);
    setBanner(null);
    try {
      const result = await triggerWealthSync();
      const warnSuffix =
        result.warnings.length > 0 ? ` (${result.warnings.length} warning(s))` : '';
      setBanner({
        type:
          result.status === 'error' ? 'error' : result.status === 'partial' ? 'warning' : 'success',
        text: `Sync ${result.status}: ${result.accounts_synced} account(s), ${result.holdings_synced} holding(s), ${result.transactions_synced} transaction(s)${warnSuffix}.`,
      });
      await refreshAll();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setBanner({ type: 'error', text: getErrorMessage(err, 'Wealth sync failed.') });
    } finally {
      setSyncing(false);
    }
  };

  const handleOwnerChange = (nextOwner: WealthOwnerScope) => {
    setOwner(nextOwner);
    setTxPage(0);
    if (nextOwner !== 'user' && nextOwner !== 'spouse') {
      setIncludeHalfJoint(false);
    }
  };

  const handleSelectAccount = (nextId: number | null) => {
    setTxPage(0);
    onSelectAccount(nextId);
  };

  const allAccounts = overview?.accounts ?? [];
  const selectedAccountItem =
    selectedAccountId !== null
      ? (allAccounts.find((item) => item.account.id === selectedAccountId) ?? null)
      : null;

  const overviewMatchesSelection = overview !== null && overview.account_id === selectedAccountId;
  const holdingsMatchesSelection = holdings !== null && holdings.account_id === selectedAccountId;
  const txMatchesSelection = transactions !== null && transactions.account_id === selectedAccountId;

  const isEmptyState =
    !loadingOverview &&
    !overviewError &&
    overviewMatchesSelection &&
    overview.accounts.length === 0 &&
    overview.pending_review_count === 0 &&
    selectedAccountId === null;

  const showDetailHoldings =
    selectedAccountItem !== null &&
    (isInvestmentAccount(selectedAccountItem.account) ||
      selectedAccountItem.holdings_count > 0 ||
      (holdingsMatchesSelection && holdings.holdings.length > 0));

  const detailDeltaCents =
    selectedAccountItem !== null
      ? overviewMatchesSelection
        ? overview.delta_cents
        : selectedAccountItem.delta_cents
      : null;
  const detailDeltaPct =
    selectedAccountItem !== null
      ? overviewMatchesSelection
        ? overview.delta_pct
        : selectedAccountItem.delta_pct
      : null;
  const detailCoverage =
    selectedAccountItem !== null
      ? overviewMatchesSelection
        ? overview.coverage
        : selectedAccountItem.coverage
      : 'none';
  const detailBaselineDate =
    selectedAccountItem !== null
      ? overviewMatchesSelection
        ? overview.baseline_date
        : selectedAccountItem.baseline_date
      : null;

  const allAccountsSummary = overview ? resolveAllAccountsSummary(overview) : null;
  const liquid = overview?.liquid_cash_vs_tax ?? null;
  const wrapperAlloc = overview?.wrapper_allocation ?? [];
  const nonUsdExcluded = overview?.non_usd_excluded_summary ?? [];
  const syncFresh = overview?.sync_freshness;

  return (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      {/* Top Control Bar */}
      <Paper data-testid="wealth-control-bar" sx={{ p: 1.5, minWidth: 0 }}>
        <Stack
          direction={{ xs: 'column', lg: 'row' }}
          spacing={1.5}
          sx={{
            justifyContent: 'space-between',
            alignItems: { xs: 'stretch', lg: 'center' },
          }}
        >
          <Stack
            direction="row"
            spacing={1.25}
            useFlexGap
            sx={{ alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}
          >
            <ToggleButtonGroup
              size="small"
              exclusive
              value={owner}
              onChange={(_e, next: WealthOwnerScope | null) => {
                if (next) handleOwnerChange(next);
              }}
              aria-label="Household owner scope"
            >
              <ToggleButton value="overall">Overall</ToggleButton>
              <ToggleButton value="user">{ownerLabels.user}</ToggleButton>
              <ToggleButton value="spouse">{ownerLabels.spouse}</ToggleButton>
              <ToggleButton value="joint">{ownerLabels.joint}</ToggleButton>
            </ToggleButtonGroup>

            {owner === 'user' || owner === 'spouse' ? (
              <FormControlLabel
                control={
                  <Checkbox
                    size="small"
                    checked={includeHalfJoint}
                    onChange={(e) => {
                      setIncludeHalfJoint(e.target.checked);
                      setTxPage(0);
                    }}
                  />
                }
                label={
                  <Typography variant="caption" sx={{ fontWeight: 600 }}>
                    +50% {ownerLabels.joint}
                  </Typography>
                }
                sx={{ m: 0 }}
              />
            ) : null}

            <ToggleButtonGroup
              size="small"
              exclusive
              value={period}
              onChange={(_e, next: WealthPeriod | null) => {
                if (next) {
                  setPeriod(next);
                  setTxPage(0);
                }
              }}
              aria-label="Timeframe"
            >
              {PERIOD_OPTIONS.map((p) => (
                <ToggleButton key={p} value={p} data-testid={`wealth-period-${p}`}>
                  {p}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>

            <Chip
              label="+ Unvested RSUs"
              clickable
              color={includeRsu ? 'primary' : 'default'}
              variant={includeRsu ? 'filled' : 'outlined'}
              onClick={() => setIncludeRsu((prev) => !prev)}
              aria-pressed={includeRsu}
              data-testid="wealth-overlay-rsu"
              sx={{ fontWeight: 600 }}
            />
            <Chip
              label="− Est. Unpaid Tax"
              clickable
              color={includeTax ? 'warning' : 'default'}
              variant={includeTax ? 'filled' : 'outlined'}
              onClick={() => setIncludeTax((prev) => !prev)}
              aria-pressed={includeTax}
              data-testid="wealth-overlay-tax"
              sx={{ fontWeight: 600 }}
            />
          </Stack>

          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ alignItems: 'center', flexWrap: 'wrap', flexShrink: 0 }}
          >
            <Chip
              label={
                syncFresh?.last_synced_at
                  ? `Synced ${formatTimestamp(syncFresh.last_synced_at)}`
                  : 'Not synced yet'
              }
              color={syncFresh?.has_errors ? 'error' : 'default'}
              variant="outlined"
            />
            <Button
              variant="outlined"
              size="small"
              startIcon={syncing ? <CircularProgress size={14} /> : <SyncIcon />}
              disabled={syncing}
              onClick={() => {
                void handleSyncNow();
              }}
            >
              {syncing ? 'Syncing...' : 'Sync Now'}
            </Button>
            <Button
              variant="contained"
              size="small"
              startIcon={<AddIcon />}
              onClick={() => setShowManualModal(true)}
            >
              Manual Asset / Liability
            </Button>
          </Stack>
        </Stack>
      </Paper>

      {banner ? (
        <Alert severity={banner.type} onClose={() => setBanner(null)} role="status">
          {banner.text}
        </Alert>
      ) : null}

      {overviewError ? (
        <Alert
          severity="error"
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => {
                void loadOverview();
              }}
            >
              Retry
            </Button>
          }
        >
          {overviewError}
        </Alert>
      ) : null}

      {nonUsdExcluded.length > 0 ? (
        <Alert severity="warning" data-testid="wealth-non-usd-warning">
          Excluded from USD Net Worth totals:{' '}
          {nonUsdExcluded
            .map(
              (item) =>
                `${item.account_label} (${formatNativeOrUsd(item.balance_cents, item.currency)})`,
            )
            .join(', ')}
          .
        </Alert>
      ) : null}

      {syncFresh && syncFresh.warnings.length > 0 ? (
        <Alert severity="warning">Sync warnings: {syncFresh.warnings.join(' · ')}</Alert>
      ) : null}

      {loadingOverview && !overview ? (
        <Paper sx={{ p: 4, textAlign: 'center' }}>
          <CircularProgress size={28} />
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            Loading Wealth workspace...
          </Typography>
        </Paper>
      ) : isEmptyState ? (
        <Paper data-testid="wealth-empty-state" sx={{ p: { xs: 2.5, sm: 4 } }}>
          <Stack spacing={3}>
            <Box>
              <Typography variant="h6" sx={{ fontWeight: 700 }}>
                Start Tracking Your Household Net Worth
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                Connect bank and brokerage aggregators in Settings → Integrations, or add manual
                assets and liabilities (such as real estate or mortgages) to build your command
                center.
              </Typography>
            </Box>
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: {
                  xs: 'minmax(0, 1fr)',
                  md: 'repeat(3, minmax(0, 1fr))',
                },
                gap: 2,
              }}
            >
              <Card>
                <CardContent>
                  <Stack spacing={1.25}>
                    <AccountBalanceIcon color="primary" />
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                      Connect SimpleFIN Bridge
                    </Typography>
                    <Typography variant="body2" color="text.secondary">
                      Sync banks, checking, savings, credit cards, 401(k)s, and loans securely.
                    </Typography>
                    <Button variant="outlined" size="small" onClick={onNavigateIntegrations}>
                      Open Integrations
                    </Button>
                  </Stack>
                </CardContent>
              </Card>
              <Card>
                <CardContent>
                  <Stack spacing={1.25}>
                    <ShowChartIcon color="primary" />
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                      Connect SnapTrade
                    </Typography>
                    <Typography variant="body2" color="text.secondary">
                      Read-only brokerage links with security-level holdings and investment
                      activity.
                    </Typography>
                    <Button variant="outlined" size="small" onClick={onNavigateIntegrations}>
                      Open Integrations
                    </Button>
                  </Stack>
                </CardContent>
              </Card>
              <Card>
                <CardContent>
                  <Stack spacing={1.25}>
                    <AddIcon color="primary" />
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                      Add Manual Asset / Liability
                    </Typography>
                    <Typography variant="body2" color="text.secondary">
                      Track homes, mortgages, private loans, or accounts with CSV history backfill.
                    </Typography>
                    <Button
                      variant="contained"
                      size="small"
                      onClick={() => setShowManualModal(true)}
                    >
                      + Manual Asset / Liability
                    </Button>
                  </Stack>
                </CardContent>
              </Card>
            </Box>
          </Stack>
        </Paper>
      ) : overview ? (
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: {
              xs: 'minmax(0, 1fr)',
              lg: '310px minmax(0, 1fr)',
            },
            gap: 2,
            alignItems: 'start',
          }}
        >
          <AccountsTreeRail
            ownerScope={owner}
            includeHalfJoint={includeHalfJoint}
            ownerLabels={ownerLabels}
            period={period}
            coverage={allAccountsSummary?.coverage ?? overview.coverage}
            baselineDate={allAccountsSummary?.baselineDate ?? overview.baseline_date}
            totalNetWorthCents={allAccountsSummary?.netWorthCents ?? overview.net_worth_cents}
            totalDeltaCents={allAccountsSummary?.deltaCents ?? overview.delta_cents}
            totalDeltaPct={allAccountsSummary?.deltaPct ?? overview.delta_pct}
            accounts={allAccounts}
            selectedAccountId={selectedAccountId}
            pendingReviewCount={overview.pending_review_count}
            onSelectAccount={handleSelectAccount}
            onNavigateIntegrations={onNavigateIntegrations}
            onOpenManualAccountModal={() => setShowManualModal(true)}
          />

          <Stack spacing={2} sx={{ minWidth: 0 }}>
            {selectedAccountId !== null && selectedAccountItem ? (
              /* --- Account Detail Canvas --- */
              <>
                <Card data-testid="wealth-account-detail-header">
                  <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
                    <Stack spacing={1.5}>
                      <Stack
                        direction={{ xs: 'column', sm: 'row' }}
                        spacing={1.5}
                        sx={{
                          justifyContent: 'space-between',
                          alignItems: { xs: 'flex-start', sm: 'center' },
                        }}
                      >
                        <Box sx={{ minWidth: 0 }}>
                          <Button
                            size="small"
                            variant="text"
                            startIcon={<ArrowBackIcon />}
                            onClick={() => handleSelectAccount(null)}
                            sx={{ p: 0, mb: 0.5, minWidth: 0 }}
                          >
                            All Accounts
                          </Button>
                          <Typography variant="h6" sx={{ fontWeight: 700, lineHeight: 1.2 }}>
                            {selectedAccountItem.account.account_label}
                          </Typography>
                          <Stack
                            direction="row"
                            spacing={0.75}
                            useFlexGap
                            sx={{ mt: 0.75, flexWrap: 'wrap' }}
                          >
                            <Chip
                              label={selectedAccountItem.account.institution}
                              variant="outlined"
                            />
                            {selectedAccountItem.account.account_last4 ? (
                              <Chip
                                label={`••••${selectedAccountItem.account.account_last4}`}
                                variant="outlined"
                              />
                            ) : null}
                            <Chip
                              label={
                                ownerLabels[selectedAccountItem.account.owner] ||
                                selectedAccountItem.account.owner
                              }
                              variant="outlined"
                            />
                            <Chip
                              label={formatTaxWrapperLabel(selectedAccountItem.account.tax_wrapper)}
                              variant="outlined"
                            />
                            {selectedAccountItem.account.account_subtype ? (
                              <Chip
                                label={formatAccountSubtypeLabel(
                                  selectedAccountItem.account.account_subtype,
                                )}
                                variant="outlined"
                              />
                            ) : null}
                            <Chip
                              label={
                                formatSourceBadge(
                                  selectedAccountItem.sources,
                                  selectedAccountItem.account.source_kind,
                                ).label
                              }
                              color={
                                formatSourceBadge(
                                  selectedAccountItem.sources,
                                  selectedAccountItem.account.source_kind,
                                ).color
                              }
                              variant="outlined"
                            />
                            {!isUsdCurrency(selectedAccountItem.account.currency) ? (
                              <Chip
                                label={(selectedAccountItem.account.currency || '').toUpperCase()}
                                color="warning"
                                variant="outlined"
                              />
                            ) : null}
                            {selectedAccountItem.account.include_in_net_worth === false ? (
                              <Chip label="Excluded from Net Worth" variant="outlined" />
                            ) : null}
                          </Stack>
                        </Box>

                        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                          <Button
                            size="small"
                            variant="contained"
                            onClick={() => setAccountModalTab('balance')}
                          >
                            Update Balance
                          </Button>
                          <Button
                            size="small"
                            variant="outlined"
                            startIcon={<HistoryIcon />}
                            onClick={() => setAccountModalTab('history')}
                          >
                            Import History
                          </Button>
                          <Button
                            size="small"
                            variant="outlined"
                            startIcon={<SettingsOutlinedIcon />}
                            onClick={() => setAccountModalTab('settings')}
                          >
                            Settings / Priority
                          </Button>
                        </Stack>
                      </Stack>

                      {selectedAccountItem.sources.length >= 2 ? (
                        <Stack
                          direction={{ xs: 'column', sm: 'row' }}
                          spacing={1}
                          sx={{
                            alignItems: { xs: 'flex-start', sm: 'center' },
                            justifyContent: 'space-between',
                            px: 1.5,
                            py: 1,
                            borderRadius: 1,
                            bgcolor: 'action.hover',
                          }}
                        >
                          <Typography variant="caption" color="text.secondary">
                            Multiple providers linked — only the active source is used for this
                            account:
                          </Typography>
                          <ToggleButtonGroup
                            exclusive
                            size="small"
                            disabled={switchingSource}
                            aria-label="Active source for account"
                            data-testid="account-active-source-toggle"
                            value={
                              selectedAccountItem.account.balance_source_priority ===
                                selectedAccountItem.account.holdings_source_priority &&
                              selectedAccountItem.account.balance_source_priority ===
                                selectedAccountItem.account.transactions_source_priority
                                ? (selectedAccountItem.account.balance_source_priority ??
                                  'snaptrade_first')
                                : null
                            }
                            onChange={(_e, next: SourcePriority | null) => {
                              if (!next) return;
                              void handleSwitchAccountSource(
                                selectedAccountItem.account.id,
                                selectedAccountItem.account.account_label,
                                next,
                              );
                            }}
                          >
                            {selectedAccountItem.sources.includes('snaptrade') ? (
                              <ToggleButton value="snaptrade_first">SnapTrade</ToggleButton>
                            ) : null}
                            {selectedAccountItem.sources.includes('simplefin') ? (
                              <ToggleButton value="simplefin_first">SimpleFIN</ToggleButton>
                            ) : null}
                            <ToggleButton value="manual_only">Manual</ToggleButton>
                          </ToggleButtonGroup>
                        </Stack>
                      ) : null}

                      <Divider />

                      <Stack
                        direction={{ xs: 'column', sm: 'row' }}
                        spacing={2}
                        sx={{ alignItems: { sm: 'baseline' }, justifyContent: 'space-between' }}
                      >
                        <Box>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ fontWeight: 700, textTransform: 'uppercase' }}
                          >
                            Account Balance
                          </Typography>
                          <Typography variant="h4" className="mono-value" sx={{ fontWeight: 700 }}>
                            {formatNativeOrUsd(
                              selectedAccountItem.balance_cents,
                              selectedAccountItem.account.currency,
                            )}
                          </Typography>
                        </Box>
                        <Stack
                          direction="row"
                          spacing={1}
                          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                        >
                          <Chip
                            icon={
                              (detailDeltaCents ?? 0) < 0 ? (
                                <TrendingDownIcon />
                              ) : (
                                <TrendingUpIcon />
                              )
                            }
                            label={
                              detailDeltaCents !== null
                                ? `${formatNativeOrUsd(detailDeltaCents, selectedAccountItem.account.currency, { showSign: true })} (${formatDeltaPercent(detailDeltaPct)})`
                                : 'No period change'
                            }
                            color={
                              detailDeltaCents === null
                                ? 'default'
                                : detailDeltaCents > 0
                                  ? 'success'
                                  : detailDeltaCents < 0
                                    ? 'error'
                                    : 'default'
                            }
                            variant="outlined"
                            className="mono-value"
                          />
                          <Typography variant="caption" color="text.secondary">
                            {formatPeriodDeltaLabel(period, detailCoverage, detailBaselineDate)}
                          </Typography>
                        </Stack>
                      </Stack>

                      {overviewMatchesSelection ? (
                        <NetWorthTrendChart
                          points={overview.trend}
                          period={period}
                          coverage={overview.coverage}
                          baselineDate={overview.baseline_date}
                          title={`${selectedAccountItem.account.account_label} balance trend`}
                          currency={selectedAccountItem.account.currency || 'USD'}
                          height={240}
                        />
                      ) : (
                        <Box
                          data-testid="wealth-detail-chart-loading"
                          sx={{
                            border: 1,
                            borderColor: 'divider',
                            borderRadius: 1.5,
                            p: 3,
                            minHeight: 160,
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 1,
                          }}
                        >
                          <CircularProgress size={22} />
                          <Typography variant="caption" color="text.secondary">
                            Loading {selectedAccountItem.account.account_label} balance history...
                          </Typography>
                        </Box>
                      )}
                    </Stack>
                  </CardContent>
                </Card>

                {showDetailHoldings ? (
                  <HoldingsTableCard
                    holdings={holdingsMatchesSelection ? holdings : null}
                    loading={loadingHoldings || !holdingsMatchesSelection}
                    error={holdingsError}
                    onRetry={() => {
                      void loadHoldings();
                    }}
                    period={period}
                    sort={holdingsSort}
                    onSortChange={setHoldingsSort}
                    accounts={allAccounts}
                    selectedAccountId={selectedAccountId}
                    currency={selectedAccountItem.account.currency || 'USD'}
                    onChanged={refreshAll}
                    onUnauthorized={onUnauthorized}
                  />
                ) : null}

                <TransactionsCashFlowCard
                  data={txMatchesSelection ? transactions : null}
                  loading={loadingTx || !txMatchesSelection}
                  error={txError}
                  onRetry={() => {
                    void loadTransactions();
                  }}
                  period={period}
                  searchQuery={txSearch}
                  onSearchChange={(q) => {
                    setTxSearch(q);
                    setTxPage(0);
                  }}
                  includeTradesAndTransfers={includeTradesAndTransfers}
                  onToggleTradesAndTransfers={(checked) => {
                    setIncludeTradesAndTransfers(checked);
                    setTxPage(0);
                  }}
                  page={txPage}
                  pageSize={TX_PAGE_SIZE}
                  onPageChange={setTxPage}
                  showAccountColumn={false}
                  currency={selectedAccountItem.account.currency || 'USD'}
                  onTransactionUpdated={refreshAll}
                  onUnauthorized={onUnauthorized}
                />
              </>
            ) : selectedAccountId !== null && !selectedAccountItem ? (
              <Alert
                severity="info"
                action={
                  <Button color="inherit" size="small" onClick={() => handleSelectAccount(null)}>
                    Back to All Accounts
                  </Button>
                }
              >
                The selected account (#{selectedAccountId}) was not found or is no longer active.
              </Alert>
            ) : !overviewMatchesSelection ? (
              <Paper data-testid="wealth-command-center-loading" sx={{ p: 4, textAlign: 'center' }}>
                <CircularProgress size={26} />
                <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                  Loading household wealth overview...
                </Typography>
              </Paper>
            ) : (
              /* --- Unified Command Center (All Accounts) --- */
              <>
                {/* Row 1: Net Worth Hero + Chart (8 cols) | Individuals + Liquid Cash vs Unpaid Tax (4 cols) */}
                <Box
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: {
                      xs: 'minmax(0, 1fr)',
                      xl: 'minmax(0, 2fr) minmax(290px, 1fr)',
                    },
                    gap: 2,
                    alignItems: 'stretch',
                  }}
                >
                  <Card sx={{ minWidth: 0 }}>
                    <CardContent sx={{ p: 2.25, '&:last-child': { pb: 2.25 } }}>
                      <Stack spacing={1.5}>
                        <Stack
                          direction={{ xs: 'column', sm: 'row' }}
                          spacing={1.5}
                          sx={{
                            justifyContent: 'space-between',
                            alignItems: { xs: 'flex-start', sm: 'flex-start' },
                          }}
                        >
                          <Box sx={{ minWidth: 0 }}>
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              sx={{
                                fontWeight: 700,
                                textTransform: 'uppercase',
                                letterSpacing: '0.05em',
                              }}
                            >
                              Net Worth
                              {owner !== 'overall'
                                ? ` · ${ownerLabels[owner]}${includeHalfJoint ? ` + 50% ${ownerLabels.joint}` : ''}`
                                : ' · Overall'}
                            </Typography>
                            <Typography
                              variant="h4"
                              className="mono-value"
                              sx={{ fontWeight: 700, mt: 0.25 }}
                            >
                              {formatCurrency(overview.net_worth_cents)}
                            </Typography>
                            <Stack
                              direction="row"
                              spacing={1.5}
                              useFlexGap
                              sx={{ mt: 0.5, flexWrap: 'wrap' }}
                            >
                              <Typography variant="caption" color="text.secondary">
                                Assets:{' '}
                                <Box
                                  component="span"
                                  className="mono-value"
                                  sx={{ fontWeight: 600, color: 'text.primary' }}
                                >
                                  {formatCurrency(overview.assets_cents)}
                                </Box>
                              </Typography>
                              <Typography variant="caption" color="text.secondary">
                                Liabilities:{' '}
                                <Box
                                  component="span"
                                  className="mono-value"
                                  sx={{ fontWeight: 600, color: 'error.main' }}
                                >
                                  {formatCurrency(overview.liabilities_cents)}
                                </Box>
                              </Typography>
                            </Stack>
                          </Box>

                          <Stack
                            sx={{ alignItems: { xs: 'flex-start', sm: 'flex-end' } }}
                            spacing={0.5}
                          >
                            <Chip
                              icon={
                                (overview.delta_cents ?? 0) < 0 ? (
                                  <TrendingDownIcon />
                                ) : (
                                  <TrendingUpIcon />
                                )
                              }
                              label={
                                overview.delta_cents !== null
                                  ? `${formatCurrency(overview.delta_cents, { showSign: true })} (${formatDeltaPercent(overview.delta_pct)})`
                                  : 'No period change'
                              }
                              color={
                                overview.delta_cents === null
                                  ? 'default'
                                  : overview.delta_cents > 0
                                    ? 'success'
                                    : overview.delta_cents < 0
                                      ? 'error'
                                      : 'default'
                              }
                              variant="outlined"
                              className="mono-value"
                              sx={{ fontWeight: 700 }}
                            />
                            <Typography variant="caption" color="text.secondary">
                              {formatPeriodDeltaLabel(
                                period,
                                overview.coverage,
                                overview.baseline_date,
                              )}
                            </Typography>
                          </Stack>
                        </Stack>

                        {includeRsu || includeTax ? (
                          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                            {includeRsu ? (
                              <Chip
                                variant="outlined"
                                color="primary"
                                label={`RSUs (after-tax): +${formatCurrency(overview.rsu_overlay.after_tax_rsu_value_cents)} (gross ${formatCurrency(overview.rsu_overlay.gross_rsu_value_cents)})`}
                              />
                            ) : null}
                            {includeTax ? (
                              <Chip
                                variant="outlined"
                                color="warning"
                                label={`Est. unpaid tax (${overview.tax_overlay.tax_year}): −${formatCurrency(overview.tax_overlay.unpaid_tax_cents)}`}
                              />
                            ) : null}
                          </Stack>
                        ) : null}

                        <NetWorthTrendChart
                          points={overview.trend}
                          period={period}
                          coverage={overview.coverage}
                          baselineDate={overview.baseline_date}
                          title="Household net worth trend"
                          height={250}
                        />
                      </Stack>
                    </CardContent>
                  </Card>

                  <Stack spacing={1.5} sx={{ minWidth: 0 }}>
                    {(['user', 'spouse', 'joint'] as OwnerRole[]).map((role) => {
                      const ind = overview.individuals[role];
                      const active = owner === role;
                      return (
                        <Card
                          key={role}
                          sx={{
                            borderColor: active ? 'primary.main' : 'divider',
                          }}
                        >
                          <CardActionArea onClick={() => handleOwnerChange(role)}>
                            <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                              <Stack
                                direction="row"
                                spacing={1}
                                sx={{ justifyContent: 'space-between', alignItems: 'center' }}
                              >
                                <Box sx={{ minWidth: 0 }}>
                                  <Typography
                                    variant="caption"
                                    color="text.secondary"
                                    sx={{ fontWeight: 700, textTransform: 'uppercase' }}
                                  >
                                    {ind.display_name || ownerLabels[role]}
                                  </Typography>
                                  <Typography
                                    variant="h6"
                                    className="mono-value"
                                    sx={{ fontWeight: 700 }}
                                  >
                                    {formatCurrency(ind.net_worth_cents)}
                                  </Typography>
                                </Box>
                                <Box sx={{ textAlign: 'right', flexShrink: 0 }}>
                                  <Typography
                                    variant="caption"
                                    className="mono-value"
                                    sx={{
                                      display: 'block',
                                      fontWeight: 700,
                                      color: getDeltaColor(ind.delta_cents),
                                    }}
                                  >
                                    {ind.delta_cents !== null
                                      ? formatCurrency(ind.delta_cents, { showSign: true })
                                      : '—'}
                                  </Typography>
                                  <Typography
                                    variant="caption"
                                    className="mono-value"
                                    sx={{
                                      display: 'block',
                                      color: getDeltaColor(ind.delta_cents),
                                    }}
                                  >
                                    {formatDeltaPercent(ind.delta_pct)}
                                  </Typography>
                                </Box>
                              </Stack>
                            </CardContent>
                          </CardActionArea>
                        </Card>
                      );
                    })}

                    <Card data-testid="wealth-liquid-cash-card" sx={{ flex: 1 }}>
                      <CardContent sx={{ p: 1.75, '&:last-child': { pb: 1.75 } }}>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{
                            fontWeight: 700,
                            textTransform: 'uppercase',
                            letterSpacing: '0.04em',
                          }}
                        >
                          Liquid Cash vs. Unpaid Tax
                        </Typography>
                        {liquid ? (
                          <Stack spacing={0.75} sx={{ mt: 1 }}>
                            <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                              <Typography variant="body2" color="text.secondary">
                                Liquid Cash
                              </Typography>
                              <Typography
                                variant="body2"
                                className="mono-value"
                                sx={{ fontWeight: 700 }}
                              >
                                {formatCurrency(liquid.liquid_cash_cents)}
                              </Typography>
                            </Stack>
                            <Typography variant="caption" color="text.secondary">
                              Cash accounts {formatCurrency(liquid.checking_savings_mm_cents)} ·
                              Sweep {formatCurrency(liquid.brokerage_cash_sweep_cents)}
                            </Typography>
                            <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                              <Typography variant="body2" color="text.secondary">
                                Est. Unpaid Tax
                              </Typography>
                              <Typography
                                variant="body2"
                                className="mono-value"
                                sx={{ fontWeight: 700, color: 'warning.main' }}
                              >
                                {formatCurrency(liquid.estimated_unpaid_tax_cents)}
                              </Typography>
                            </Stack>
                            <Divider />
                            <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                                Net After Tax
                              </Typography>
                              <Typography
                                variant="body2"
                                className="mono-value"
                                sx={{
                                  fontWeight: 700,
                                  color: getDeltaColor(liquid.net_cash_after_tax_cents),
                                }}
                              >
                                {formatCurrency(liquid.net_cash_after_tax_cents)}
                              </Typography>
                            </Stack>
                            {liquid.coverage_ratio !== null ? (
                              <Typography variant="caption" color="text.secondary">
                                Coverage ratio: {liquid.coverage_ratio.toFixed(2)}×
                              </Typography>
                            ) : null}
                          </Stack>
                        ) : null}
                      </CardContent>
                    </Card>
                  </Stack>
                </Box>

                {/* Row 2: Holdings Performance (8 cols) | Allocation by Tax Wrapper (4 cols) */}
                <Box
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: {
                      xs: 'minmax(0, 1fr)',
                      xl: 'minmax(0, 2fr) minmax(290px, 1fr)',
                    },
                    gap: 2,
                    alignItems: 'start',
                  }}
                >
                  <HoldingsTableCard
                    holdings={holdingsMatchesSelection ? holdings : null}
                    loading={loadingHoldings || !holdingsMatchesSelection}
                    error={holdingsError}
                    onRetry={() => {
                      void loadHoldings();
                    }}
                    period={period}
                    sort={holdingsSort}
                    onSortChange={setHoldingsSort}
                    accounts={allAccounts}
                    selectedAccountId={null}
                    onChanged={refreshAll}
                    onUnauthorized={onUnauthorized}
                  />

                  <Card data-testid="wealth-allocation-card" sx={{ minWidth: 0 }}>
                    <CardContent sx={{ p: 2, '&:last-child': { pb: 2 } }}>
                      <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1.5 }}>
                        Allocation by Tax Wrapper
                      </Typography>
                      {wrapperAlloc.length === 0 ? (
                        <Typography variant="body2" color="text.secondary">
                          No asset wrapper balances yet.
                        </Typography>
                      ) : (
                        <Stack spacing={1.5}>
                          <Box
                            role="img"
                            aria-label="Allocation by tax wrapper stacked bar"
                            sx={{
                              display: 'flex',
                              width: '100%',
                              height: 16,
                              borderRadius: 1,
                              overflow: 'hidden',
                              bgcolor: 'action.hover',
                            }}
                          >
                            {wrapperAlloc.map((seg, idx) => (
                              <Box
                                key={seg.tax_wrapper}
                                sx={{
                                  flexGrow: Math.max(0.01, seg.share_pct),
                                  bgcolor: WRAPPER_BAR_COLORS[idx % WRAPPER_BAR_COLORS.length],
                                }}
                              />
                            ))}
                          </Box>

                          <Stack spacing={1}>
                            {wrapperAlloc.map((seg, idx) => (
                              <Stack
                                key={seg.tax_wrapper}
                                direction="row"
                                spacing={1}
                                sx={{ justifyContent: 'space-between', alignItems: 'center' }}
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
                                      borderRadius: 0.5,
                                      flexShrink: 0,
                                      bgcolor: WRAPPER_BAR_COLORS[idx % WRAPPER_BAR_COLORS.length],
                                    }}
                                  />
                                  <Box sx={{ minWidth: 0 }}>
                                    <Typography variant="body2" sx={{ fontWeight: 600 }} noWrap>
                                      {seg.label}
                                    </Typography>
                                    <Typography variant="caption" color="text.secondary">
                                      {seg.account_count} account
                                      {seg.account_count === 1 ? '' : 's'}
                                    </Typography>
                                  </Box>
                                </Stack>
                                <Box sx={{ textAlign: 'right', flexShrink: 0 }}>
                                  <Typography
                                    variant="body2"
                                    className="mono-value"
                                    sx={{ fontWeight: 700 }}
                                  >
                                    {formatCurrency(seg.total_cents)}
                                  </Typography>
                                  <Typography
                                    variant="caption"
                                    color="text.secondary"
                                    className="mono-value"
                                  >
                                    {seg.share_pct.toFixed(1)}%
                                  </Typography>
                                </Box>
                              </Stack>
                            ))}
                          </Stack>
                        </Stack>
                      )}
                    </CardContent>
                  </Card>
                </Box>

                {/* Row 3: Transactions & Cash Flow */}
                <TransactionsCashFlowCard
                  data={txMatchesSelection ? transactions : null}
                  loading={loadingTx || !txMatchesSelection}
                  error={txError}
                  onRetry={() => {
                    void loadTransactions();
                  }}
                  period={period}
                  searchQuery={txSearch}
                  onSearchChange={(q) => {
                    setTxSearch(q);
                    setTxPage(0);
                  }}
                  includeTradesAndTransfers={includeTradesAndTransfers}
                  onToggleTradesAndTransfers={(checked) => {
                    setIncludeTradesAndTransfers(checked);
                    setTxPage(0);
                  }}
                  page={txPage}
                  pageSize={TX_PAGE_SIZE}
                  onPageChange={setTxPage}
                  showAccountColumn
                  onTransactionUpdated={refreshAll}
                  onUnauthorized={onUnauthorized}
                />
              </>
            )}
          </Stack>
        </Box>
      ) : null}

      <ManualAccountModal
        open={showManualModal}
        ownerLabels={ownerLabels}
        onClose={() => setShowManualModal(false)}
        onCreated={async (acct) => {
          setShowManualModal(false);
          setBanner({
            type: 'success',
            text: `Created manual account "${acct.account_label}".`,
          });
          await refreshAll();
        }}
        onUnauthorized={onUnauthorized}
      />

      <AccountBalanceHistoryModal
        open={accountModalTab !== null && selectedAccountItem !== null}
        initialTab={accountModalTab ?? 'balance'}
        account={selectedAccountItem?.account ?? null}
        currentBalanceCents={selectedAccountItem?.balance_cents ?? 0}
        ownerLabels={ownerLabels}
        onClose={() => setAccountModalTab(null)}
        onSaved={async (msg) => {
          setAccountModalTab(null);
          setBanner({ type: 'success', text: msg });
          await refreshAll();
        }}
        onUnauthorized={onUnauthorized}
      />
    </Stack>
  );
}
