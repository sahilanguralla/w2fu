import AccountBalanceWalletOutlinedIcon from '@mui/icons-material/AccountBalanceWalletOutlined';
import AddIcon from '@mui/icons-material/Add';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type {
  HistoryCoverage,
  WealthAccountTreeItem,
  WealthBucketScope,
  WealthOwnerScope,
  WealthPeriod,
} from '@w2fu/shared';
import React, { useMemo, useState } from 'react';
import type { OwnerLabels } from '../../api/client';
import { formatCurrency } from '../../shared/formatters';
import {
  formatDeltaPercent,
  formatNativeOrUsd,
  formatPeriodDeltaLabel,
  formatSourceBadge,
  groupWealthAccounts,
  isAccountInWealthScope,
  isUsdCurrency,
  type WealthTreeGroupKey,
} from './wealth-helpers';

export interface AccountsTreeRailProps {
  ownerScope: WealthOwnerScope;
  includeHalfJoint: boolean;
  wealthScope?: WealthBucketScope;
  deductCardsFromAccessible?: boolean;
  ownerLabels: OwnerLabels;
  period: WealthPeriod;
  coverage: HistoryCoverage;
  baselineDate: string | null;
  totalNetWorthCents: number;
  totalDeltaCents: number | null;
  totalDeltaPct: number | null;
  accounts: WealthAccountTreeItem[];
  selectedAccountId: number | null;
  pendingReviewCount: number;
  onSelectAccount: (accountId: number | null) => void;
  onNavigateAccounts: () => void;
  onOpenManualAccountModal: () => void;
}

function getAllAccountsLabel(ownerScope: WealthOwnerScope, ownerLabels: OwnerLabels): string {
  switch (ownerScope) {
    case 'user':
      return `All ${ownerLabels.user} Accounts`;
    case 'spouse':
      return `All ${ownerLabels.spouse} Accounts`;
    case 'joint':
      return `All ${ownerLabels.joint} Accounts`;
    default:
      return 'All Household Accounts';
  }
}

export default function AccountsTreeRail({
  ownerScope,
  includeHalfJoint,
  wealthScope = 'total',
  deductCardsFromAccessible = true,
  ownerLabels,
  period,
  coverage,
  baselineDate,
  totalNetWorthCents,
  totalDeltaCents,
  totalDeltaPct,
  accounts,
  selectedAccountId,
  pendingReviewCount,
  onSelectAccount,
  onNavigateAccounts,
  onOpenManualAccountModal,
}: AccountsTreeRailProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<WealthTreeGroupKey, boolean>>({
    cash_taxable: true,
    retirement_hsa: true,
    real_estate_other: true,
    equity_comp: true,
    credit_debt: true,
  });

  const visibleAccounts = useMemo(() => {
    if (ownerScope === 'overall') {
      return accounts;
    }
    return accounts.filter((item) => {
      if (item.account.id === selectedAccountId) return true;
      if (item.account.owner === ownerScope) return true;
      if (
        includeHalfJoint &&
        (ownerScope === 'user' || ownerScope === 'spouse') &&
        item.account.owner === 'joint'
      ) {
        return true;
      }
      return false;
    });
  }, [accounts, includeHalfJoint, ownerScope, selectedAccountId]);

  const groups = useMemo(() => groupWealthAccounts(visibleAccounts), [visibleAccounts]);
  const hiddenCount = accounts.length - visibleAccounts.length;
  const allAccountsLabel = getAllAccountsLabel(ownerScope, ownerLabels);

  const selectedItem =
    selectedAccountId !== null
      ? (accounts.find((item) => item.account.id === selectedAccountId) ?? null)
      : null;

  const toggleGroup = (key: WealthTreeGroupKey) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleChooseAccount = (accountId: number | null) => {
    onSelectAccount(accountId);
    setMobileOpen(false);
  };

  const totalDeltaColor =
    totalDeltaCents === null
      ? 'text.secondary'
      : totalDeltaCents > 0
        ? 'success.main'
        : totalDeltaCents < 0
          ? 'error.main'
          : 'text.secondary';

  const treeContent = (
    <Stack spacing={1.5} data-testid="wealth-accounts-tree">
      <ListItemButton
        selected={selectedAccountId === null}
        onClick={() => handleChooseAccount(null)}
        data-testid="wealth-all-accounts-btn"
        sx={{
          border: 1,
          borderColor: selectedAccountId === null ? 'primary.main' : 'divider',
          borderRadius: 1.5,
          px: 1.5,
          py: 1.25,
          display: 'block',
        }}
      >
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 0.25 }}>
          <AccountBalanceWalletOutlinedIcon fontSize="small" color="primary" />
          <Typography variant="subtitle2" sx={{ fontWeight: 700, minWidth: 0 }} noWrap>
            {allAccountsLabel}
          </Typography>
        </Stack>
        <Stack
          direction="row"
          spacing={1}
          sx={{ justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap' }}
        >
          <Typography variant="body1" className="mono-value" sx={{ fontWeight: 700 }}>
            {formatCurrency(totalNetWorthCents)}
          </Typography>
          <Typography
            variant="caption"
            className="mono-value"
            sx={{ color: totalDeltaColor, fontWeight: 600 }}
          >
            {totalDeltaCents !== null
              ? `${formatCurrency(totalDeltaCents, { showSign: true })} (${formatDeltaPercent(totalDeltaPct)})`
              : '—'}
          </Typography>
        </Stack>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
          {formatPeriodDeltaLabel(period, coverage, baselineDate)}
        </Typography>
      </ListItemButton>

      {pendingReviewCount > 0 ? (
        <Alert
          severity="warning"
          icon={<WarningAmberIcon fontSize="small" />}
          data-testid="wealth-pending-review-alert"
          sx={{ py: 0.75, '& .MuiAlert-message': { width: '100%' } }}
        >
          <Typography variant="caption" sx={{ display: 'block', fontWeight: 700 }}>
            {pendingReviewCount} duplicate account{pendingReviewCount === 1 ? '' : 's'} pending
            review
          </Typography>
          <Button
            type="button"
            size="small"
            color="warning"
            variant="text"
            onClick={onNavigateAccounts}
            sx={{ p: 0, mt: 0.25, minWidth: 0 }}
          >
            Review in Settings → Accounts
          </Button>
        </Alert>
      ) : null}

      <Divider />

      <Stack spacing={1}>
        {groups.map((group) => {
          const isOpen = expandedGroups[group.key];
          const groupDeltaColor =
            group.delta_cents === null
              ? 'text.secondary'
              : group.delta_cents > 0
                ? 'success.main'
                : group.delta_cents < 0
                  ? 'error.main'
                  : 'text.secondary';

          return (
            <Box key={group.key} sx={{ minWidth: 0 }}>
              <Box
                component="button"
                type="button"
                onClick={() => toggleGroup(group.key)}
                aria-expanded={isOpen}
                sx={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 1,
                  px: 0.75,
                  py: 0.5,
                  border: 0,
                  bgcolor: 'transparent',
                  cursor: 'pointer',
                  color: 'text.primary',
                  borderRadius: 1,
                  textAlign: 'left',
                  '&:hover': { bgcolor: 'action.hover' },
                }}
              >
                <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', minWidth: 0 }}>
                  {isOpen ? (
                    <ExpandLessIcon fontSize="small" color="action" />
                  ) : (
                    <ExpandMoreIcon fontSize="small" color="action" />
                  )}
                  <Typography
                    variant="caption"
                    sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}
                    noWrap
                  >
                    {group.label}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    ({group.items.length})
                  </Typography>
                </Stack>
                <Box sx={{ textAlign: 'right', flexShrink: 0 }}>
                  <Typography
                    variant="caption"
                    className="mono-value"
                    sx={{ display: 'block', fontWeight: 700 }}
                  >
                    {formatCurrency(group.total_cents)}
                  </Typography>
                  {group.delta_cents !== null ? (
                    <Typography
                      variant="caption"
                      className="mono-value"
                      sx={{ display: 'block', color: groupDeltaColor, fontSize: '0.68rem' }}
                    >
                      {formatCurrency(group.delta_cents, { showSign: true })}
                    </Typography>
                  ) : null}
                </Box>
              </Box>

              <Collapse in={isOpen} timeout="auto">
                {group.items.length === 0 ? (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ display: 'block', pl: 3.5, py: 0.5 }}
                  >
                    No accounts
                  </Typography>
                ) : (
                  <List disablePadding dense sx={{ mt: 0.25 }}>
                    {[...group.items]
                      .sort((a, b) => {
                        const aRoot = a.account.parent_account_id ?? a.account.id;
                        const bRoot = b.account.parent_account_id ?? b.account.id;
                        if (aRoot === bRoot)
                          return (
                            Number(a.account.parent_account_id != null) -
                              Number(b.account.parent_account_id != null) ||
                            a.account.id - b.account.id
                          );
                        return aRoot - bRoot;
                      })
                      .map((item) => {
                        const acct = item.account;
                        const parent = accounts.find(
                          (candidate) => candidate.account.id === acct.parent_account_id,
                        )?.account;
                        const parentVisible = group.items.some(
                          (candidate) => candidate.account.id === acct.parent_account_id,
                        );
                        const selected = selectedAccountId === acct.id;
                        const nonUsd = !isUsdCurrency(acct.currency);
                        const sourceBadge = formatSourceBadge(
                          item.sources,
                          acct.source_kind,
                          item.primary_source,
                          acct.balance_source_priority,
                        );
                        const inActiveScope = isAccountInWealthScope(
                          acct,
                          wealthScope,
                          deductCardsFromAccessible,
                        );
                        const rowDeltaColor =
                          item.delta_cents === null
                            ? 'text.secondary'
                            : item.delta_cents > 0
                              ? 'success.main'
                              : item.delta_cents < 0
                                ? 'error.main'
                                : 'text.secondary';

                        return (
                          <ListItemButton
                            key={acct.id}
                            selected={selected}
                            onClick={() => handleChooseAccount(acct.id)}
                            data-testid={`wealth-account-row-${acct.id}`}
                            sx={{
                              borderRadius: 1,
                              px: 1,
                              py: 0.75,
                              mb: 0.25,
                              display: 'block',
                              borderLeft: 3,
                              borderColor: selected ? 'primary.main' : 'transparent',
                              ml: parentVisible ? 2 : 0,
                              opacity: inActiveScope || selected ? 1 : 0.55,
                            }}
                          >
                            <Stack
                              direction="row"
                              spacing={1}
                              sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
                            >
                              <Box sx={{ minWidth: 0, flex: 1 }}>
                                <Typography
                                  variant="body2"
                                  sx={{ fontWeight: 600, lineHeight: 1.25 }}
                                  noWrap
                                >
                                  {acct.account_label}
                                </Typography>
                                <Typography variant="caption" color="text.secondary" noWrap>
                                  {acct.institution}
                                  {acct.account_last4 ? ` · ••••${acct.account_last4}` : ''}
                                </Typography>
                              </Box>
                              <Box sx={{ textAlign: 'right', flexShrink: 0 }}>
                                <Typography
                                  variant="body2"
                                  className="mono-value"
                                  sx={{ fontWeight: 700, lineHeight: 1.25 }}
                                >
                                  {formatNativeOrUsd(item.balance_cents, acct.currency)}
                                </Typography>
                                <Typography
                                  variant="caption"
                                  className="mono-value"
                                  sx={{
                                    display: 'block',
                                    color: rowDeltaColor,
                                    fontSize: '0.7rem',
                                  }}
                                >
                                  {item.delta_cents !== null
                                    ? formatNativeOrUsd(item.delta_cents, acct.currency, {
                                        showSign: true,
                                      })
                                    : '—'}
                                </Typography>
                              </Box>
                            </Stack>
                            <Stack
                              direction="row"
                              spacing={0.5}
                              useFlexGap
                              sx={{ mt: 0.5, flexWrap: 'wrap' }}
                            >
                              <Chip
                                label={ownerLabels[acct.owner] || acct.owner}
                                variant="outlined"
                                sx={{ height: 18, fontSize: '0.68rem' }}
                              />
                              {parent ? (
                                <Chip
                                  label={
                                    parentVisible ? 'Add-on' : `Add-on of ${parent.account_label}`
                                  }
                                  variant="outlined"
                                  sx={{ height: 18, fontSize: '0.68rem' }}
                                />
                              ) : null}
                              {parent && acct.include_in_net_worth === false ? (
                                <Chip
                                  label="Included in primary"
                                  variant="outlined"
                                  sx={{ height: 18, fontSize: '0.68rem' }}
                                />
                              ) : null}
                              <Chip
                                label={sourceBadge.label}
                                color={sourceBadge.color}
                                variant="outlined"
                                sx={{ height: 18, fontSize: '0.68rem' }}
                              />
                              {nonUsd ? (
                                <Chip
                                  label={(acct.currency || '').toUpperCase()}
                                  color="warning"
                                  variant="outlined"
                                  sx={{ height: 18, fontSize: '0.68rem' }}
                                />
                              ) : null}
                              {acct.include_in_net_worth === false ? (
                                <Chip
                                  label="Excluded"
                                  color="default"
                                  variant="outlined"
                                  sx={{ height: 18, fontSize: '0.68rem' }}
                                />
                              ) : null}
                              {item.rsu_balance_mode === 'available_only' ? (
                                <Chip
                                  label="Vested Only"
                                  color="info"
                                  variant="outlined"
                                  sx={{ height: 18, fontSize: '0.68rem' }}
                                />
                              ) : null}
                            </Stack>
                            {item.rsu_balance_mode === 'available_only' &&
                            typeof item.unvested_excluded_cents === 'number' &&
                            item.unvested_excluded_cents > 0 ? (
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{ display: 'block', mt: 0.35, fontSize: '0.68rem' }}
                              >
                                {formatNativeOrUsd(item.unvested_excluded_cents, acct.currency)}{' '}
                                unvested excluded
                              </Typography>
                            ) : null}
                          </ListItemButton>
                        );
                      })}
                  </List>
                )}
              </Collapse>
            </Box>
          );
        })}
      </Stack>

      {hiddenCount > 0 ? (
        <Typography variant="caption" color="text.secondary" sx={{ px: 0.5 }}>
          {hiddenCount} account{hiddenCount === 1 ? '' : 's'} hidden by owner filter. Switch to
          Overall to view all.
        </Typography>
      ) : null}

      <Divider />

      <Button
        variant="outlined"
        size="small"
        startIcon={<AddIcon />}
        onClick={onOpenManualAccountModal}
        fullWidth
      >
        Manual Asset / Liability
      </Button>
    </Stack>
  );

  return (
    <Box sx={{ minWidth: 0 }}>
      {/* Mobile / tablet collapsible selector */}
      <Paper sx={{ display: { xs: 'block', lg: 'none' }, p: 1.25 }}>
        <Button
          fullWidth
          variant="text"
          color="inherit"
          onClick={() => setMobileOpen((prev) => !prev)}
          aria-expanded={mobileOpen}
          data-testid="wealth-mobile-accounts-toggle"
          sx={{
            justifyContent: 'space-between',
            textAlign: 'left',
            px: 0.5,
            py: 0.25,
          }}
        >
          <Box sx={{ minWidth: 0, pr: 1 }}>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', fontWeight: 700, textTransform: 'uppercase' }}
            >
              Accounts
              {pendingReviewCount > 0 ? ` · ${pendingReviewCount} review` : ''}
            </Typography>
            <Typography variant="body2" sx={{ fontWeight: 700 }} noWrap>
              {selectedItem ? selectedItem.account.account_label : allAccountsLabel}
            </Typography>
          </Box>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
            <Typography variant="body2" className="mono-value" sx={{ fontWeight: 700 }}>
              {selectedItem
                ? formatNativeOrUsd(selectedItem.balance_cents, selectedItem.account.currency)
                : formatCurrency(totalNetWorthCents)}
            </Typography>
            {mobileOpen ? <ExpandLessIcon /> : <ExpandMoreIcon />}
          </Stack>
        </Button>
        <Collapse in={mobileOpen} timeout="auto">
          <Box sx={{ pt: 1.25 }}>{treeContent}</Box>
        </Collapse>
      </Paper>

      {/* Desktop sticky-friendly left rail */}
      <Paper
        sx={{
          display: { xs: 'none', lg: 'block' },
          p: 1.5,
        }}
      >
        {treeContent}
      </Paper>
    </Box>
  );
}
