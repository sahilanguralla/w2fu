import AddIcon from '@mui/icons-material/Add';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import RestoreFromTrashIcon from '@mui/icons-material/RestoreFromTrash';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import {
  resolvePrimaryDataSource,
  type AccountManagementSummary,
  type AccountRecord,
  type AddonCardSuggestion,
  type PrimaryDataSource,
  type WealthConnectionsResponse,
  type WealthProviderAccountWithAccount,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  archiveAccount,
  getErrorMessage,
  getWealthConnections,
  linkWealthProviderAccount,
  listAccounts,
  type OwnerLabels,
  restoreAccount,
  updateAccount,
} from '../../api/client';
import {
  ResponsiveTableBox,
  SectionHeader,
  StatusChip,
} from '../../shared/components/UiPrimitives';
import {
  formatAccountSubtypeLabel,
  formatNativeOrUsd,
  formatTaxWrapperLabel,
} from '../wealth/wealth-helpers';
import AccountConfigureDrawer from './AccountConfigureDrawer';
import {
  filterVisibleIgnoredFeeds,
  formatPrimarySourceBadge,
  getAccountMaskDisplay,
  getAccountNotes,
} from './account-helpers';
import AddAccountModal from './AddAccountModal';
import RemoveAccountDialog from './RemoveAccountDialog';

export interface AccountsHubSummary {
  activeCount: number;
  archivedCount: number;
  pendingReviewCount: number;
  connectionCount: number;
}

export interface AccountsManagementSectionProps {
  ownerLabels: OwnerLabels;
  initialEditAccountId?: number | null;
  onConsumedInitialEditAccount?: () => void;
  onNavigateConnections: () => void;
  onNavigateWealthAccount?: (accountId: number) => void;
  onAccountsChanged?: () => void | Promise<void>;
  onSummaryChange?: (summary: AccountsHubSummary) => void;
}

type SourceFilter = 'all' | PrimaryDataSource;

interface BannerState {
  type: 'error' | 'success' | 'warning' | 'info';
  text: string;
}

function formatCanonicalAccountOption(acct: AccountRecord, ownerLabels: OwnerLabels): string {
  const mask = acct.account_last4 ? ` · ****${acct.account_last4}` : '';
  const owner = ownerLabels[acct.owner] || acct.owner;
  return `${acct.account_label} (${acct.institution}${mask} · ${owner})`;
}

export default function AccountsManagementSection({
  ownerLabels,
  initialEditAccountId = null,
  onConsumedInitialEditAccount,
  onNavigateConnections,
  onNavigateWealthAccount,
  onAccountsChanged,
  onSummaryChange,
}: AccountsManagementSectionProps) {
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [summariesById, setSummariesById] = useState<Record<number, AccountManagementSummary>>({});
  const [addonSuggestions, setAddonSuggestions] = useState<AddonCardSuggestion[]>([]);
  const [connectionsData, setConnectionsData] = useState<WealthConnectionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<BannerState | null>(null);

  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showRemoved, setShowRemoved] = useState(false);

  const [editingAccountId, setEditingAccountId] = useState<number | null>(null);
  const [consumedInitialId, setConsumedInitialId] = useState<number | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<AccountRecord | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<number | null>(null);

  const [selectedReviewTargets, setSelectedReviewTargets] = useState<Record<number, string>>({});
  const [linkingFeedId, setLinkingFeedId] = useState<number | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [acctRes, connRes] = await Promise.all([
        listAccounts({ includeArchived: true, withSummaries: true }),
        getWealthConnections().catch(() => null),
      ]);
      const nextAccounts = Array.isArray(acctRes?.accounts) ? acctRes.accounts : [];
      const nextSummaries = acctRes?.summaries_by_id ?? {};
      setAccounts(nextAccounts);
      setSummariesById(nextSummaries);
      setAddonSuggestions(acctRes?.addon_card_suggestions ?? []);
      setConnectionsData(connRes);

      const activeCount = nextAccounts.filter((a) => a.is_active).length;
      const archivedCount = nextAccounts.filter((a) => !a.is_active).length;
      onSummaryChange?.({
        activeCount,
        archivedCount,
        pendingReviewCount: connRes?.pending_review_count ?? 0,
        connectionCount: Array.isArray(connRes?.connections) ? connRes.connections.length : 0,
      });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load accounts.') });
    } finally {
      setLoading(false);
    }
  }, [onSummaryChange]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadAll();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadAll]);

  // Honor deep-link from Wealth ("Manage Account") once accounts finish loading (render-time sync)
  if (!loading && initialEditAccountId && consumedInitialId !== initialEditAccountId) {
    setConsumedInitialId(initialEditAccountId);
    const found = accounts.find((a) => a.id === initialEditAccountId && a.is_active);
    if (found) {
      setEditingAccountId(found.id);
    }
  }

  useEffect(() => {
    if (consumedInitialId !== null && consumedInitialId === initialEditAccountId) {
      onConsumedInitialEditAccount?.();
    }
  }, [consumedInitialId, initialEditAccountId, onConsumedInitialEditAccount]);

  const activeAccounts = useMemo(() => accounts.filter((a) => a.is_active), [accounts]);
  const archivedAccounts = useMemo(() => accounts.filter((a) => !a.is_active), [accounts]);
  const archivedAccountIdSet = useMemo(
    () => new Set(archivedAccounts.map((a) => a.id)),
    [archivedAccounts],
  );

  const rawProviderAccounts = connectionsData?.provider_accounts;
  const providerAccounts = useMemo(
    () => (Array.isArray(rawProviderAccounts) ? rawProviderAccounts : []),
    [rawProviderAccounts],
  );

  const pendingFeeds = useMemo(
    () => providerAccounts.filter((pa) => pa.sync_status === 'pending_review'),
    [providerAccounts],
  );

  const visibleIgnoredFeeds = useMemo(
    () => filterVisibleIgnoredFeeds(providerAccounts, archivedAccountIdSet),
    [archivedAccountIdSet, providerAccounts],
  );

  const linkedFeedsByAccountId = useMemo(() => {
    const map = new Map<number, WealthProviderAccountWithAccount[]>();
    for (const pa of providerAccounts) {
      if (pa.sync_status === 'linked' && pa.canonical_account_id !== null) {
        const list = map.get(pa.canonical_account_id) ?? [];
        list.push(pa);
        map.set(pa.canonical_account_id, list);
      }
    }
    return map;
  }, [providerAccounts]);

  const getSummaryFor = useCallback(
    (acct: AccountRecord): AccountManagementSummary => {
      const existing = summariesById[acct.id];
      if (existing) return existing;
      const linked = linkedFeedsByAccountId.get(acct.id) ?? [];
      const linkedProviders = Array.from(new Set(linked.map((f) => f.provider)));
      return {
        primary_source: resolvePrimaryDataSource(acct, linkedProviders, { hasWealthData: false }),
        latest_balance_cents: null,
        latest_snapshot_date: null,
        linked_provider_count: linked.length,
        linked_providers: linkedProviders,
        linked_document_count: 0,
        has_wealth_data: false,
      };
    },
    [linkedFeedsByAccountId, summariesById],
  );

  const sourceCounts = useMemo(() => {
    const counts: Record<SourceFilter, number> = {
      all: activeAccounts.length,
      snaptrade: 0,
      simplefin: 0,
      manual: 0,
      document: 0,
    };
    for (const acct of activeAccounts) {
      const src = getSummaryFor(acct).primary_source;
      counts[src] += 1;
    }
    return counts;
  }, [activeAccounts, getSummaryFor]);

  const displayedAccounts = useMemo(() => {
    const base = showRemoved ? [...activeAccounts, ...archivedAccounts] : activeAccounts;
    const q = searchQuery.trim().toLowerCase();
    return base
      .filter((acct) => {
        const summary = getSummaryFor(acct);
        if (sourceFilter !== 'all' && summary.primary_source !== sourceFilter) {
          return false;
        }
        if (q) {
          const haystack = [
            acct.account_label,
            acct.institution,
            acct.account_last4,
            ownerLabels[acct.owner] || acct.owner,
            formatTaxWrapperLabel(acct.tax_wrapper),
            getAccountNotes(acct),
            formatPrimarySourceBadge(summary.primary_source).label,
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const aRoot = a.parent_account_id ?? a.id;
        const bRoot = b.parent_account_id ?? b.id;
        if (aRoot === bRoot)
          return (
            Number(a.parent_account_id != null) - Number(b.parent_account_id != null) || a.id - b.id
          );
        return aRoot - bRoot;
      });
  }, [
    activeAccounts,
    archivedAccounts,
    getSummaryFor,
    ownerLabels,
    searchQuery,
    showRemoved,
    sourceFilter,
  ]);

  const editingAccount =
    editingAccountId !== null
      ? (activeAccounts.find((a) => a.id === editingAccountId) ?? null)
      : null;

  const refreshAndNotify = useCallback(async () => {
    await loadAll();
    await onAccountsChanged?.();
  }, [loadAll, onAccountsChanged]);

  const handleConfirmRemove = async () => {
    if (!removeTarget) return;
    setRemoving(true);
    setRemoveError(null);
    setBanner(null);
    try {
      const res = await archiveAccount(removeTarget.id);
      const removedName = removeTarget.account_label;
      const ignoredCount = res.ignored_provider_account_ids.length;
      setRemoveTarget(null);
      if (editingAccountId === removeTarget.id) {
        setEditingAccountId(null);
      }
      await refreshAndNotify();
      setBanner({
        type: 'success',
        text:
          ignoredCount > 0
            ? `Removed "${removedName}" and marked ${ignoredCount} provider feed(s) ignored. Enable "Show removed" anytime to restore.`
            : `Removed "${removedName}". Enable "Show removed" anytime to restore.`,
      });
    } catch (err: unknown) {
      setRemoveError(getErrorMessage(err, 'Failed to remove account.'));
    } finally {
      setRemoving(false);
    }
  };

  const handleRestoreAccount = async (acct: AccountRecord) => {
    setRestoringId(acct.id);
    setBanner(null);
    try {
      const res = await restoreAccount(acct.id);
      await refreshAndNotify();
      const relinked = res.relinked_provider_account_ids.length;
      setBanner({
        type: 'success',
        text:
          relinked > 0
            ? `Restored "${acct.account_label}" and re-linked ${relinked} provider feed(s).`
            : `Restored "${acct.account_label}".`,
      });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to restore account.') });
    } finally {
      setRestoringId(null);
    }
  };

  const handleProviderFeedAction = async (
    pa: WealthProviderAccountWithAccount,
    action: 'link_existing' | 'create_new' | 'ignore',
    explicitTargetId?: number,
  ) => {
    let targetAccountId: number | undefined;
    if (action === 'link_existing') {
      const parsed =
        explicitTargetId !== undefined
          ? explicitTargetId
          : Number(selectedReviewTargets[pa.id] ?? '');
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setBanner({ type: 'error', text: 'Select a target account first.' });
        return;
      }
      targetAccountId = parsed;
    }

    setLinkingFeedId(pa.id);
    setBanner(null);
    try {
      await linkWealthProviderAccount(pa.id, {
        action,
        canonical_account_id: targetAccountId,
      });
      await refreshAndNotify();
      const name = pa.account_name || pa.external_account_id;
      setBanner({
        type: 'success',
        text:
          action === 'ignore'
            ? `Ignored "${name}".`
            : action === 'create_new'
              ? `Created account for "${name}".`
              : `Linked "${name}" to the selected account.`,
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to update provider feed link.'),
      });
    } finally {
      setLinkingFeedId(null);
    }
  };

  const connectionCount = Array.isArray(connectionsData?.connections)
    ? connectionsData.connections.length
    : 0;

  return (
    <Stack component="section" spacing={2.5} aria-labelledby="settings-accounts-heading">
      <SectionHeader
        kicker="accounts"
        title={`Accounts (${activeAccounts.length})`}
        subtitle="Manage tax wrappers, Net Worth classification, primary data source, duplicate merges, and account removal in one place"
        action={
          <>
            <Button
              type="button"
              size="small"
              variant="outlined"
              data-testid="manage-connections-btn"
              onClick={onNavigateConnections}
            >
              Manage Connections{connectionCount > 0 ? ` (${connectionCount})` : ''}
            </Button>
            <Button
              type="button"
              size="small"
              variant="contained"
              startIcon={<AddIcon />}
              data-testid="open-add-account-btn"
              onClick={() => setShowAddModal(true)}
            >
              Add Account
            </Button>
          </>
        }
      />

      {banner ? (
        <Alert severity={banner.type} onClose={() => setBanner(null)} role="status">
          {banner.text}
        </Alert>
      ) : null}

      {addonSuggestions.length > 0 ? (
        <Card sx={{ borderColor: 'info.main' }}>
          <CardHeader title="Possible add-on credit cards" />
          <CardContent>
            <Stack spacing={1.5}>
              {addonSuggestions.map((suggestion) => {
                const addon = accounts.find(
                  (account) => account.id === suggestion.addon_account_id,
                );
                const primary = accounts.find(
                  (account) => account.id === suggestion.primary_account_id,
                );
                if (!addon || !primary) return null;
                return (
                  <Stack
                    key={`${addon.id}-${primary.id}`}
                    direction={{ xs: 'column', sm: 'row' }}
                    spacing={1}
                    sx={{ alignItems: { sm: 'center' } }}
                  >
                    <Typography sx={{ flex: 1 }}>
                      {addon.account_label} → {primary.account_label} ·{' '}
                      {suggestion.matched_tx_count} matching transactions
                    </Typography>
                    <Button
                      size="small"
                      onClick={async () => {
                        try {
                          await updateAccount(addon.id, { parent_account_id: primary.id });
                          await loadAll();
                        } catch (error) {
                          setBanner({
                            type: 'error',
                            text: getErrorMessage(error, 'Could not link cards.'),
                          });
                        }
                      }}
                    >
                      Link as Add-on Card
                    </Button>
                    <Button
                      size="small"
                      onClick={async () => {
                        try {
                          await updateAccount(addon.id, {
                            assumptions_json: {
                              ...addon.assumptions_json,
                              addon_suggestion_dismissed_primary_ids: [
                                ...(Array.isArray(
                                  addon.assumptions_json.addon_suggestion_dismissed_primary_ids,
                                )
                                  ? addon.assumptions_json.addon_suggestion_dismissed_primary_ids
                                  : []),
                                primary.id,
                              ],
                            },
                          });
                          await loadAll();
                        } catch (error) {
                          setBanner({
                            type: 'error',
                            text: getErrorMessage(error, 'Could not dismiss suggestion.'),
                          });
                        }
                      }}
                    >
                      Dismiss
                    </Button>
                  </Stack>
                );
              })}
            </Stack>
          </CardContent>
        </Card>
      ) : null}

      {/* Needs Review Queue (discovered duplicate / unlinked provider feeds) */}
      {pendingFeeds.length > 0 ? (
        <Card
          aria-labelledby="pending-review-heading"
          data-testid="accounts-pending-review-card"
          sx={{ borderColor: 'warning.main' }}
        >
          <CardHeader
            title={
              <Stack
                direction="row"
                spacing={1}
                sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}
              >
                <Typography id="pending-review-heading" variant="subtitle1">
                  Needs Review — Discovered Provider Feeds
                </Typography>
                <StatusChip
                  label={`${pendingFeeds.length} pending review`}
                  color="warning"
                  testId="pending-review-count-chip"
                />
              </Stack>
            }
            subheader="Merge discovered SimpleFIN or SnapTrade feeds into an existing account, keep separate, or ignore to prevent double-counting"
            sx={{ pb: 1 }}
          />
          <Divider />
          <CardContent>
            <Stack spacing={1.5}>
              {pendingFeeds.map((pa) => {
                const busy = linkingFeedId === pa.id;
                const candidateIds = Array.isArray(pa.metadata_json?.candidate_account_ids)
                  ? (pa.metadata_json.candidate_account_ids as number[])
                  : [];
                const defaultTarget =
                  selectedReviewTargets[pa.id] ??
                  (candidateIds[0] && activeAccounts.some((a) => a.id === candidateIds[0])
                    ? String(candidateIds[0])
                    : '');

                return (
                  <Box
                    key={pa.id}
                    sx={{
                      p: 1.5,
                      borderRadius: 1.5,
                      border: 1,
                      borderColor: 'divider',
                      bgcolor: 'action.hover',
                    }}
                  >
                    <Stack spacing={1.25}>
                      <Stack
                        direction={{ xs: 'column', sm: 'row' }}
                        spacing={1}
                        sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
                      >
                        <Box>
                          <Stack
                            direction="row"
                            spacing={0.75}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <Chip
                              size="small"
                              variant="outlined"
                              color={pa.provider === 'snaptrade' ? 'primary' : 'secondary'}
                              label={pa.provider === 'snaptrade' ? 'SnapTrade' : 'SimpleFIN'}
                            />
                            <Typography variant="body2" sx={{ fontWeight: 700 }}>
                              {pa.account_name || pa.external_account_id}
                            </Typography>
                            <StatusChip
                              label="Pending Review"
                              color="warning"
                              testId={`provider-status-${pa.id}`}
                            />
                          </Stack>
                          <Typography variant="caption" color="text.secondary">
                            {pa.institution_name || 'Unknown institution'}
                            {pa.account_number_last4 ? ` · ****${pa.account_number_last4}` : ''}
                            {pa.account_type_raw ? ` · ${pa.account_type_raw}` : ''}
                            {pa.raw_balance_cents !== null
                              ? ` · ${formatNativeOrUsd(pa.raw_balance_cents, pa.currency)}`
                              : ''}
                          </Typography>
                        </Box>
                      </Stack>

                      <Stack
                        direction="row"
                        spacing={1}
                        useFlexGap
                        sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                      >
                        <FormControl size="small" sx={{ minWidth: 220, flex: 1 }}>
                          <InputLabel id={`pending-target-label-${pa.id}`}>
                            Target Account
                          </InputLabel>
                          <Select<string>
                            labelId={`pending-target-label-${pa.id}`}
                            id={`pending-target-select-${pa.id}`}
                            label="Target Account"
                            value={defaultTarget}
                            disabled={busy}
                            onChange={(e) =>
                              setSelectedReviewTargets((prev) => ({
                                ...prev,
                                [pa.id]: String(e.target.value),
                              }))
                            }
                          >
                            {activeAccounts.map((acct) => (
                              <MenuItem key={acct.id} value={String(acct.id)}>
                                {formatCanonicalAccountOption(acct, ownerLabels)}
                              </MenuItem>
                            ))}
                          </Select>
                        </FormControl>

                        <Button
                          type="button"
                          size="small"
                          variant="contained"
                          disabled={busy || !defaultTarget}
                          data-testid={`merge-existing-btn-${pa.id}`}
                          onClick={() => {
                            if (!selectedReviewTargets[pa.id] && defaultTarget) {
                              setSelectedReviewTargets((prev) => ({
                                ...prev,
                                [pa.id]: defaultTarget,
                              }));
                            }
                            void handleProviderFeedAction(
                              pa,
                              'link_existing',
                              Number(defaultTarget),
                            );
                          }}
                        >
                          Merge with Existing
                        </Button>
                        <Button
                          type="button"
                          size="small"
                          variant="outlined"
                          disabled={busy}
                          onClick={() => {
                            void handleProviderFeedAction(pa, 'create_new');
                          }}
                        >
                          Keep Separate
                        </Button>
                        <Button
                          type="button"
                          size="small"
                          color="inherit"
                          disabled={busy}
                          onClick={() => {
                            void handleProviderFeedAction(pa, 'ignore');
                          }}
                        >
                          Ignore
                        </Button>
                      </Stack>
                    </Stack>
                  </Box>
                );
              })}
            </Stack>
          </CardContent>
        </Card>
      ) : null}

      {/* Unified Accounts Directory */}
      <Card>
        <CardHeader
          title={
            <Typography id="settings-accounts-heading" variant="subtitle1">
              Household Accounts
            </Typography>
          }
          subheader="Each account uses a single active data source at a time. Click any active account to configure tax, Net Worth, or data source settings."
          sx={{ pb: 1 }}
        />
        <Divider />

        {/* Filter & Search Bar */}
        <Box sx={{ px: 2, py: 1.5, borderBottom: 1, borderColor: 'divider' }}>
          <Stack
            direction={{ xs: 'column', md: 'row' }}
            spacing={1.5}
            sx={{ justifyContent: 'space-between', alignItems: { md: 'center' } }}
          >
            <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
              {(
                [
                  { id: 'all', label: `All (${sourceCounts.all})` },
                  { id: 'snaptrade', label: `SnapTrade (${sourceCounts.snaptrade})` },
                  { id: 'simplefin', label: `SimpleFIN (${sourceCounts.simplefin})` },
                  { id: 'manual', label: `Manual (${sourceCounts.manual})` },
                  { id: 'document', label: `Tax Docs (${sourceCounts.document})` },
                ] as const
              ).map((chip) => (
                <Chip
                  key={chip.id}
                  label={chip.label}
                  clickable
                  color={sourceFilter === chip.id ? 'primary' : 'default'}
                  variant={sourceFilter === chip.id ? 'filled' : 'outlined'}
                  onClick={() => setSourceFilter(chip.id)}
                  data-testid={`accounts-filter-${chip.id}`}
                />
              ))}
            </Stack>

            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1.25}
              sx={{ alignItems: { sm: 'center' } }}
            >
              {archivedAccounts.length > 0 || showRemoved ? (
                <FormControlLabel
                  control={
                    <Checkbox
                      size="small"
                      checked={showRemoved}
                      onChange={(e) => setShowRemoved(e.target.checked)}
                      slotProps={{
                        input: {
                          'data-testid': 'show-removed-accounts-checkbox',
                        } as React.InputHTMLAttributes<HTMLInputElement>,
                      }}
                    />
                  }
                  label={
                    <Typography variant="caption" sx={{ fontWeight: 600 }}>
                      Show removed ({archivedAccounts.length})
                    </Typography>
                  }
                  sx={{ m: 0 }}
                />
              ) : null}

              <TextField
                size="small"
                placeholder="Search accounts..."
                aria-label="Search accounts"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                sx={{ minWidth: { xs: '100%', sm: 210 } }}
              />
            </Stack>
          </Stack>
        </Box>

        <ResponsiveTableBox>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Account</TableCell>
                <TableCell>Owner</TableCell>
                <TableCell>Tax Wrapper &amp; Type</TableCell>
                <TableCell>Data Source</TableCell>
                <TableCell align="right">Balance</TableCell>
                <TableCell align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell colSpan={6}>
                    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', py: 2 }}>
                      <CircularProgress size={18} />
                      <Typography variant="body2" color="text.secondary">
                        Loading accounts...
                      </Typography>
                    </Stack>
                  </TableCell>
                </TableRow>
              ) : displayedAccounts.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6}>
                    <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
                      {activeAccounts.length === 0
                        ? 'No active accounts yet. Click "Add Account" or connect SimpleFIN / SnapTrade in Connections.'
                        : 'No accounts match the current filter.'}
                    </Typography>
                  </TableCell>
                </TableRow>
              ) : (
                displayedAccounts.map((acct) => {
                  const summary = getSummaryFor(acct);
                  const badge = formatPrimarySourceBadge(summary.primary_source);
                  const currency = (acct.currency || 'USD').toUpperCase();
                  const balanceText =
                    summary.latest_balance_cents !== null
                      ? formatNativeOrUsd(summary.latest_balance_cents, currency)
                      : '—';
                  const isRemoved = !acct.is_active;
                  const isRestoring = restoringId === acct.id;

                  return (
                    <TableRow
                      key={acct.id}
                      hover={!isRemoved}
                      data-testid={`account-row-${acct.id}`}
                      onClick={() => {
                        if (!isRemoved) setEditingAccountId(acct.id);
                      }}
                      sx={{
                        cursor: isRemoved ? 'default' : 'pointer',
                        opacity: isRemoved ? 0.72 : 1,
                      }}
                    >
                      <TableCell>
                        <Stack spacing={0.25}>
                          <Stack
                            direction="row"
                            spacing={0.75}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <Typography variant="body2" sx={{ fontWeight: 600 }}>
                              {acct.parent_account_id != null ? '↳ ' : ''}
                              {acct.account_label}
                            </Typography>
                            {acct.parent_account_id != null ? (
                              <Chip label="Add-on" size="small" variant="outlined" />
                            ) : null}
                            {isRemoved ? (
                              <Chip
                                label="Removed"
                                color="default"
                                variant="outlined"
                                size="small"
                              />
                            ) : null}
                          </Stack>
                          <Typography variant="caption" color="text.secondary">
                            {acct.institution}
                            {acct.account_last4 ? ` · ${getAccountMaskDisplay(acct)}` : ''}
                            {acct.include_in_net_worth === false
                              ? acct.parent_account_id != null
                                ? ' · Balance in primary'
                                : ' · Excluded from Net Worth'
                              : ''}
                          </Typography>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <StatusChip label={ownerLabels[acct.owner] || acct.owner} />
                      </TableCell>
                      <TableCell>
                        <Stack spacing={0.25}>
                          <Typography variant="body2" sx={{ fontWeight: 500 }}>
                            {formatTaxWrapperLabel(acct.tax_wrapper)}
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            {(acct.account_kind ?? 'asset') === 'liability' ? 'Liability' : 'Asset'}
                            {acct.account_subtype
                              ? ` · ${formatAccountSubtypeLabel(acct.account_subtype)}`
                              : ''}
                          </Typography>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <Chip
                          size="small"
                          variant="outlined"
                          color={badge.color}
                          label={badge.label}
                          data-testid={`account-primary-source-${acct.id}`}
                        />
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        {balanceText}
                      </TableCell>
                      <TableCell
                        align="right"
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                      >
                        {isRemoved ? (
                          <Button
                            type="button"
                            size="small"
                            variant="outlined"
                            startIcon={<RestoreFromTrashIcon fontSize="small" />}
                            disabled={isRestoring}
                            data-testid={`restore-account-btn-${acct.id}`}
                            onClick={() => {
                              void handleRestoreAccount(acct);
                            }}
                          >
                            {isRestoring ? 'Restoring...' : 'Restore'}
                          </Button>
                        ) : (
                          <Stack direction="row" spacing={0.75} sx={{ justifyContent: 'flex-end' }}>
                            <Button
                              type="button"
                              size="small"
                              variant="outlined"
                              data-testid={`configure-account-btn-${acct.id}`}
                              onClick={() => setEditingAccountId(acct.id)}
                            >
                              Configure
                            </Button>
                            <Button
                              type="button"
                              size="small"
                              color="error"
                              variant="text"
                              data-testid={`remove-account-btn-${acct.id}`}
                              onClick={() => {
                                setRemoveError(null);
                                setRemoveTarget(acct);
                              }}
                            >
                              Remove
                            </Button>
                          </Stack>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </ResponsiveTableBox>
      </Card>

      {/* Ignored Provider Feeds Accordion (excludes archive-ignored feeds owned by removed accounts) */}
      {visibleIgnoredFeeds.length > 0 ? (
        <Accordion variant="outlined" disableGutters data-testid="ignored-provider-feeds-accordion">
          <AccordionSummary expandIcon={<ExpandMoreIcon />}>
            <Typography variant="subtitle2">
              Ignored Provider Feeds ({visibleIgnoredFeeds.length}) — skipped on future syncs
            </Typography>
          </AccordionSummary>
          <AccordionDetails sx={{ p: 0 }}>
            <ResponsiveTableBox>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Provider Feed</TableCell>
                    <TableCell align="right">Raw Balance</TableCell>
                    <TableCell>Actions</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {visibleIgnoredFeeds.map((pa) => {
                    const busy = linkingFeedId === pa.id;
                    const targetVal = selectedReviewTargets[pa.id] ?? '';
                    return (
                      <TableRow key={pa.id}>
                        <TableCell>
                          <Stack spacing={0.25}>
                            <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                              <Chip
                                size="small"
                                variant="outlined"
                                label={pa.provider === 'snaptrade' ? 'SnapTrade' : 'SimpleFIN'}
                              />
                              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                {pa.account_name || pa.external_account_id}
                              </Typography>
                            </Stack>
                            <Typography variant="caption" color="text.secondary">
                              {pa.institution_name || 'Unknown institution'}
                              {pa.account_number_last4 ? ` · ****${pa.account_number_last4}` : ''}
                            </Typography>
                          </Stack>
                        </TableCell>
                        <TableCell align="right" className="mono-value">
                          {pa.raw_balance_cents !== null
                            ? formatNativeOrUsd(pa.raw_balance_cents, pa.currency)
                            : '—'}
                        </TableCell>
                        <TableCell>
                          <Stack
                            direction="row"
                            spacing={1}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <FormControl size="small" sx={{ minWidth: 180 }}>
                              <InputLabel id={`ignored-target-label-${pa.id}`}>
                                Target Account
                              </InputLabel>
                              <Select<string>
                                labelId={`ignored-target-label-${pa.id}`}
                                id={`ignored-target-select-${pa.id}`}
                                label="Target Account"
                                value={targetVal}
                                disabled={busy}
                                onChange={(e) =>
                                  setSelectedReviewTargets((prev) => ({
                                    ...prev,
                                    [pa.id]: String(e.target.value),
                                  }))
                                }
                              >
                                {activeAccounts.map((acct) => (
                                  <MenuItem key={acct.id} value={String(acct.id)}>
                                    {formatCanonicalAccountOption(acct, ownerLabels)}
                                  </MenuItem>
                                ))}
                              </Select>
                            </FormControl>
                            <Button
                              type="button"
                              size="small"
                              variant="outlined"
                              disabled={busy || !targetVal}
                              onClick={() => {
                                void handleProviderFeedAction(pa, 'link_existing');
                              }}
                            >
                              Link Existing
                            </Button>
                            <Button
                              type="button"
                              size="small"
                              variant="outlined"
                              disabled={busy}
                              data-testid={`restore-ignored-feed-btn-${pa.id}`}
                              onClick={() => {
                                void handleProviderFeedAction(pa, 'create_new');
                              }}
                            >
                              Restore as Account
                            </Button>
                          </Stack>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </ResponsiveTableBox>
          </AccordionDetails>
        </Accordion>
      ) : null}

      {/* Unified Slide-Over Configure Drawer */}
      <AccountConfigureDrawer
        account={editingAccount}
        summary={editingAccount ? getSummaryFor(editingAccount) : null}
        allActiveAccounts={activeAccounts}
        linkedFeeds={editingAccount ? (linkedFeedsByAccountId.get(editingAccount.id) ?? []) : []}
        ownerLabels={ownerLabels}
        onClose={() => setEditingAccountId(null)}
        onSaved={async (message) => {
          setEditingAccountId(null);
          await refreshAndNotify();
          setBanner({ type: 'success', text: message });
        }}
        onRequestRemove={(acct) => {
          setRemoveError(null);
          setRemoveTarget(acct);
        }}
        onOpenInWealth={onNavigateWealthAccount}
      />

      {/* Unified Add Account Modal */}
      <AddAccountModal
        open={showAddModal}
        ownerLabels={ownerLabels}
        onClose={() => setShowAddModal(false)}
        onCreated={async (created) => {
          setShowAddModal(false);
          await refreshAndNotify();
          setBanner({ type: 'success', text: `Created account "${created.account_label}".` });
        }}
      />

      {/* Soft-Remove Confirmation Dialog */}
      <RemoveAccountDialog
        account={removeTarget}
        summary={removeTarget ? getSummaryFor(removeTarget) : null}
        removing={removing}
        error={removeError}
        onClose={() => {
          setRemoveTarget(null);
          setRemoveError(null);
        }}
        onConfirm={handleConfirmRemove}
      />
    </Stack>
  );
}
