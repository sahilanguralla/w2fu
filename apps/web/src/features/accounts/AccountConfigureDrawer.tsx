import CloseIcon from '@mui/icons-material/Close';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type {
  AccountKind,
  AccountManagementSummary,
  AccountRecord,
  AccountSubtype,
  OwnerRole,
  PrimaryDataSource,
  RsuBalanceMode,
  TaxWrapper,
  WealthProviderAccountWithAccount,
} from '@w2fu/shared';
import React, { useMemo, useState } from 'react';
import {
  getErrorMessage,
  linkWealthProviderAccount,
  type OwnerLabels,
  updateAccount,
} from '../../api/client';
import {
  ACCOUNT_SUBTYPE_OPTIONS,
  formatNativeOrUsd,
  isEquityPlanLikeAccount,
  RSU_BALANCE_MODE_OPTIONS,
  TAX_WRAPPER_OPTIONS,
} from '../wealth/wealth-helpers';
import {
  formatPrimarySourceBadge,
  getAccountMaskDisplay,
  getAccountNotes,
  getAvailablePrimarySources,
  hasMixedLegacyPriorities,
  resolveDrawerPriorityUpdate,
} from './account-helpers';

type DrawerTab = 'general' | 'wealth' | 'source';

export interface AccountConfigureDrawerProps {
  account: AccountRecord | null;
  summary: AccountManagementSummary | null;
  allActiveAccounts: AccountRecord[];
  linkedFeeds: WealthProviderAccountWithAccount[];
  ownerLabels: OwnerLabels;
  onClose: () => void;
  onSaved: (message: string) => void | Promise<void>;
  onRequestRemove: (account: AccountRecord) => void;
  onOpenInWealth?: (accountId: number) => void;
}

interface PendingMergeState {
  feed: WealthProviderAccountWithAccount;
  targetAccountId: number;
}

function formatCanonicalAccountOption(acct: AccountRecord, ownerLabels: OwnerLabels): string {
  const mask = acct.account_last4 ? ` · ****${acct.account_last4}` : '';
  const owner = ownerLabels[acct.owner] || acct.owner;
  return `${acct.account_label} (${acct.institution}${mask} · ${owner})`;
}

export default function AccountConfigureDrawer({
  account,
  summary,
  allActiveAccounts,
  linkedFeeds,
  ownerLabels,
  onClose,
  onSaved,
  onRequestRemove,
  onOpenInWealth,
}: AccountConfigureDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>('general');
  const [syncedAccountKey, setSyncedAccountKey] = useState('');

  const [accountLabel, setAccountLabel] = useState('');
  const [owner, setOwner] = useState<OwnerRole>('joint');
  const [taxWrapper, setTaxWrapper] = useState<TaxWrapper>('taxable');
  const [planNumber, setPlanNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [accountKind, setAccountKind] = useState<AccountKind>('asset');
  const [accountSubtype, setAccountSubtype] = useState<AccountSubtype>('general');
  const [rsuBalanceMode, setRsuBalanceMode] = useState<RsuBalanceMode>('full_balance');
  const [includeInNetWorth, setIncludeInNetWorth] = useState(true);
  const [parentAccountId, setParentAccountId] = useState<number | null>(null);
  const [initialPrimarySource, setInitialPrimarySource] = useState<PrimaryDataSource>('manual');
  const [selectedPrimarySource, setSelectedPrimarySource] = useState<PrimaryDataSource>('manual');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [relinkTargets, setRelinkTargets] = useState<Record<number, string>>({});
  const [feedBusyId, setFeedBusyId] = useState<number | null>(null);
  const [pendingMerge, setPendingMerge] = useState<PendingMergeState | null>(null);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  const accountKey = account
    ? `${account.id}:${account.updated_at}:${summary?.primary_source ?? ''}:${linkedFeeds.length}`
    : '';
  if (accountKey !== syncedAccountKey) {
    setSyncedAccountKey(accountKey);
    if (account) {
      setActiveTab('general');
      setAccountLabel(account.account_label);
      setOwner(account.owner);
      setTaxWrapper(account.tax_wrapper);
      setPlanNumber(account.plan_number || '');
      setNotes(getAccountNotes(account));
      setAccountKind(account.account_kind ?? 'asset');
      setAccountSubtype(account.account_subtype ?? 'general');
      setRsuBalanceMode(account.rsu_balance_mode ?? 'full_balance');
      setIncludeInNetWorth(account.include_in_net_worth !== false);
      setParentAccountId(account.parent_account_id ?? null);
      const initSource = summary?.primary_source ?? 'manual';
      setInitialPrimarySource(initSource);
      setSelectedPrimarySource(initSource);
      setError(null);
      setRelinkTargets({});
      setPendingMerge(null);
      setMergeError(null);
    }
  }

  const availableSources = useMemo(() => {
    if (!account) return ['manual'] as PrimaryDataSource[];
    return getAvailablePrimarySources(
      account,
      summary?.linked_providers ?? linkedFeeds.map((f) => f.provider),
      summary?.has_wealth_data ?? false,
    );
  }, [account, linkedFeeds, summary?.has_wealth_data, summary?.linked_providers]);

  const activeAccountById = useMemo(
    () => new Map(allActiveAccounts.map((a) => [a.id, a])),
    [allActiveAccounts],
  );

  if (!account) {
    return null;
  }

  const currency = (account.currency || 'USD').toUpperCase();
  const balanceDisplay =
    summary?.latest_balance_cents !== null && summary?.latest_balance_cents !== undefined
      ? formatNativeOrUsd(summary.latest_balance_cents, currency)
      : '—';
  const mixedLegacy = hasMixedLegacyPriorities(account);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedLabel = accountLabel.trim();
    if (!trimmedLabel) {
      setError('Account name cannot be empty.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const updatedAssumptions = {
        ...(account.assumptions_json && typeof account.assumptions_json === 'object'
          ? account.assumptions_json
          : {}),
        notes: notes.trim(),
      };
      const nextPriority = resolveDrawerPriorityUpdate(
        account,
        initialPrimarySource,
        selectedPrimarySource,
      );
      await updateAccount(account.id, {
        account_label: trimmedLabel,
        owner,
        tax_wrapper: taxWrapper,
        plan_number: planNumber.trim(),
        assumptions_json: updatedAssumptions,
        account_kind: accountKind,
        account_subtype: accountSubtype,
        rsu_balance_mode: rsuBalanceMode,
        include_in_net_worth: includeInNetWorth,
        parent_account_id: parentAccountId,
        ...(nextPriority ? { primary_source_priority: nextPriority } : {}),
      });
      await onSaved(`Updated settings for "${trimmedLabel}".`);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to update account settings.'));
    } finally {
      setSaving(false);
    }
  };

  const handleIgnoreFeed = async (feed: WealthProviderAccountWithAccount) => {
    setFeedBusyId(feed.id);
    setError(null);
    try {
      await linkWealthProviderAccount(feed.id, { action: 'ignore' });
      await onSaved(`Ignored provider feed "${feed.account_name || feed.external_account_id}".`);
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to ignore provider feed.'));
    } finally {
      setFeedBusyId(null);
    }
  };

  const handleRequestRelink = (feed: WealthProviderAccountWithAccount) => {
    const rawTarget = relinkTargets[feed.id] ?? '';
    const targetId = Number(rawTarget);
    if (!Number.isInteger(targetId) || targetId <= 0 || targetId === account.id) {
      setError('Select a different target account to re-link.');
      return;
    }
    setMergeError(null);
    setPendingMerge({ feed, targetAccountId: targetId });
  };

  const handleConfirmMerge = async () => {
    if (!pendingMerge) return;
    setMerging(true);
    setMergeError(null);
    try {
      await linkWealthProviderAccount(pendingMerge.feed.id, {
        action: 'link_existing',
        canonical_account_id: pendingMerge.targetAccountId,
        confirm_merge: true,
      });
      const feedName = pendingMerge.feed.account_name || pendingMerge.feed.external_account_id;
      setPendingMerge(null);
      await onSaved(`Merged "${feedName}" into the selected account.`);
    } catch (err: unknown) {
      setMergeError(getErrorMessage(err, 'Failed to merge provider account.'));
    } finally {
      setMerging(false);
    }
  };

  return (
    <>
      <Drawer
        anchor="right"
        open={Boolean(account)}
        onClose={() => {
          if (!saving) onClose();
        }}
        data-testid="account-configure-drawer"
        slotProps={{
          paper: {
            sx: {
              width: { xs: '100%', sm: 480 },
              maxWidth: '100%',
              display: 'flex',
              flexDirection: 'column',
            },
          },
        }}
      >
        <Box
          component="form"
          onSubmit={handleSave}
          sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}
        >
          {/* Header */}
          <Box sx={{ px: 2.5, py: 2, borderBottom: 1, borderColor: 'divider' }}>
            <Stack
              direction="row"
              spacing={1}
              sx={{ alignItems: 'flex-start', justifyContent: 'space-between' }}
            >
              <Box sx={{ minWidth: 0 }}>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  noWrap
                  sx={{ display: 'block' }}
                >
                  {account.institution}
                  {account.account_last4 ? ` · ${getAccountMaskDisplay(account)}` : ''} ·{' '}
                  <Box component="span" className="mono-value">
                    {balanceDisplay}
                  </Box>
                </Typography>
                <Typography variant="h6" noWrap>
                  {account.account_label}
                </Typography>
              </Box>
              <IconButton
                type="button"
                size="small"
                aria-label="Close account configuration"
                onClick={onClose}
                disabled={saving}
              >
                <CloseIcon fontSize="small" />
              </IconButton>
            </Stack>
          </Box>

          {/* Tabs */}
          <Box sx={{ borderBottom: 1, borderColor: 'divider', px: 2 }}>
            <Tabs
              value={activeTab}
              onChange={(_e, next: DrawerTab) => setActiveTab(next)}
              variant="scrollable"
              scrollButtons="auto"
              aria-label="Account configuration tabs"
            >
              <Tab value="general" label="General & Tax" data-testid="drawer-tab-general" />
              <Tab value="wealth" label="Wealth & Net Worth" data-testid="drawer-tab-wealth" />
              <Tab
                value="source"
                label={`Data Source (${formatPrimarySourceBadge(selectedPrimarySource).label})`}
                data-testid="drawer-tab-source"
              />
            </Tabs>
          </Box>

          {/* Body */}
          <Box sx={{ flex: 1, overflowY: 'auto', p: 2.5 }}>
            <Stack spacing={2.5}>
              {error ? <Alert severity="error">{error}</Alert> : null}

              {activeTab === 'general' ? (
                <>
                  <TextField
                    id="drawer-acct-name"
                    label="Account Name"
                    value={accountLabel}
                    onChange={(e) => setAccountLabel(e.target.value)}
                    disabled={saving}
                    required
                    fullWidth
                  />

                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                    <FormControl fullWidth disabled={saving}>
                      <InputLabel id="drawer-acct-owner-label">Owner</InputLabel>
                      <Select<OwnerRole>
                        labelId="drawer-acct-owner-label"
                        id="drawer-acct-owner"
                        label="Owner"
                        value={owner}
                        onChange={(e) => setOwner(e.target.value)}
                      >
                        <MenuItem value="user">{ownerLabels.user || 'Primary'}</MenuItem>
                        <MenuItem value="spouse">{ownerLabels.spouse || 'Spouse'}</MenuItem>
                        <MenuItem value="joint">{ownerLabels.joint || 'Joint'}</MenuItem>
                      </Select>
                    </FormControl>

                    <TextField
                      id="drawer-acct-plan"
                      label="Plan # (Optional)"
                      value={planNumber}
                      onChange={(e) => setPlanNumber(e.target.value)}
                      disabled={saving}
                      slotProps={{ htmlInput: { maxLength: 24 } }}
                      fullWidth
                    />
                  </Stack>

                  <FormControl fullWidth disabled={saving}>
                    <InputLabel id="drawer-acct-wrapper-label">Tax Wrapper</InputLabel>
                    <Select<TaxWrapper>
                      labelId="drawer-acct-wrapper-label"
                      id="drawer-acct-wrapper"
                      label="Tax Wrapper"
                      value={taxWrapper}
                      onChange={(e) => setTaxWrapper(e.target.value)}
                    >
                      {TAX_WRAPPER_OPTIONS.map((opt) => (
                        <MenuItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </MenuItem>
                      ))}
                    </Select>
                  </FormControl>

                  <Typography variant="caption" color="text.secondary">
                    Taxable accounts feed Federal &amp; State investment income. HSA accounts are
                    Federal-exempt and California-taxable. 401(k)/IRA, Roth, 529, Credit Cards, and
                    Real Estate/Loans are excluded from current-year taxable income.
                  </Typography>

                  <TextField
                    id="drawer-acct-notes"
                    label="Notes"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    disabled={saving}
                    multiline
                    minRows={3}
                    fullWidth
                  />
                </>
              ) : activeTab === 'wealth' ? (
                <>
                  {allActiveAccounts.some((other) => other.parent_account_id === account.id) ? (
                    <Alert severity="info">
                      Linked add-on cards:{' '}
                      {allActiveAccounts
                        .filter((other) => other.parent_account_id === account.id)
                        .map((other) => other.account_label)
                        .join(', ')}
                      . Matching transactions on this primary card are excluded from spending
                      totals.
                    </Alert>
                  ) : null}
                  {(taxWrapper === 'credit_card' || accountSubtype === 'credit_card') &&
                  !allActiveAccounts.some((other) => other.parent_account_id === account.id) ? (
                    <FormControl fullWidth disabled={saving}>
                      <InputLabel id="drawer-card-parent-label">Primary Card</InputLabel>
                      <Select<number | ''>
                        labelId="drawer-card-parent-label"
                        label="Primary Card"
                        value={parentAccountId ?? ''}
                        onChange={(e) => {
                          const next = e.target.value === '' ? null : Number(e.target.value);
                          if (next !== parentAccountId) setIncludeInNetWorth(next === null);
                          setParentAccountId(next);
                        }}
                      >
                        <MenuItem value="">None (Primary or standalone card)</MenuItem>
                        {allActiveAccounts
                          .filter(
                            (other) =>
                              other.id !== account.id &&
                              other.parent_account_id == null &&
                              (other.tax_wrapper === 'credit_card' ||
                                other.account_subtype === 'credit_card') &&
                              other.currency === account.currency,
                          )
                          .map((other) => (
                            <MenuItem key={other.id} value={other.id}>
                              {formatCanonicalAccountOption(other, ownerLabels)}
                            </MenuItem>
                          ))}
                      </Select>
                      <Typography variant="caption" color="text.secondary" sx={{ mt: 0.5 }}>
                        Matching charges and refunds stay on this add-on card and are excluded from
                        the primary card’s spending totals.
                      </Typography>
                    </FormControl>
                  ) : null}
                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                    <FormControl fullWidth disabled={saving}>
                      <InputLabel id="drawer-acct-kind-label">Account Kind</InputLabel>
                      <Select<AccountKind>
                        labelId="drawer-acct-kind-label"
                        id="drawer-acct-kind"
                        label="Account Kind"
                        value={accountKind}
                        onChange={(e) => setAccountKind(e.target.value)}
                      >
                        <MenuItem value="asset">Asset</MenuItem>
                        <MenuItem value="liability">Liability</MenuItem>
                      </Select>
                    </FormControl>

                    <FormControl fullWidth disabled={saving}>
                      <InputLabel id="drawer-acct-subtype-label">Subtype</InputLabel>
                      <Select<AccountSubtype>
                        labelId="drawer-acct-subtype-label"
                        id="drawer-acct-subtype"
                        label="Subtype"
                        value={accountSubtype}
                        onChange={(e) => {
                          const nextSubtype = e.target.value;
                          setAccountSubtype(nextSubtype);
                          if (nextSubtype === 'rsu_vesting') {
                            setRsuBalanceMode('exclude_unvested');
                            setIncludeInNetWorth(false);
                          }
                        }}
                      >
                        {ACCOUNT_SUBTYPE_OPTIONS.map((opt) => (
                          <MenuItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </MenuItem>
                        ))}
                      </Select>
                    </FormControl>
                  </Stack>

                  {isEquityPlanLikeAccount({
                    institution: account.institution,
                    account_subtype: accountSubtype,
                  }) || rsuBalanceMode !== 'full_balance' ? (
                    <FormControl fullWidth disabled={saving}>
                      <InputLabel id="drawer-acct-rsu-mode-label">RSU Balance Mode</InputLabel>
                      <Select<RsuBalanceMode>
                        labelId="drawer-acct-rsu-mode-label"
                        id="drawer-acct-rsu-mode"
                        label="RSU Balance Mode"
                        value={rsuBalanceMode}
                        onChange={(e) => {
                          const nextMode = e.target.value;
                          setRsuBalanceMode(nextMode);
                          if (nextMode === 'exclude_unvested') {
                            setIncludeInNetWorth(false);
                          }
                        }}
                      >
                        {RSU_BALANCE_MODE_OPTIONS.map((opt) => (
                          <MenuItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </MenuItem>
                        ))}
                      </Select>
                      <Typography variant="caption" color="text.secondary" sx={{ mt: 0.5 }}>
                        {RSU_BALANCE_MODE_OPTIONS.find((o) => o.value === rsuBalanceMode)?.helper}
                      </Typography>
                    </FormControl>
                  ) : null}

                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={includeInNetWorth}
                        onChange={(e) => setIncludeInNetWorth(e.target.checked)}
                        disabled={saving}
                      />
                    }
                    label="Include this account in Household Net Worth totals"
                  />

                  <Box
                    sx={{
                      p: 2,
                      borderRadius: 1.5,
                      border: 1,
                      borderColor: 'divider',
                      bgcolor: 'action.hover',
                    }}
                  >
                    <Stack
                      direction="row"
                      spacing={1.5}
                      sx={{
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                      }}
                    >
                      <Box>
                        <Typography variant="subtitle2">Current Balance ({currency})</Typography>
                        <Typography variant="h6" className="mono-value">
                          {balanceDisplay}
                        </Typography>
                        {summary?.latest_snapshot_date ? (
                          <Typography variant="caption" color="text.secondary">
                            As of {summary.latest_snapshot_date}
                          </Typography>
                        ) : null}
                      </Box>
                      {onOpenInWealth ? (
                        <Button
                          type="button"
                          size="small"
                          variant="outlined"
                          endIcon={<OpenInNewIcon fontSize="small" />}
                          onClick={() => onOpenInWealth(account.id)}
                        >
                          Update Balance / CSV
                        </Button>
                      ) : null}
                    </Stack>
                  </Box>
                </>
              ) : (
                <>
                  {mixedLegacy ? (
                    <Alert severity="info">
                      This account previously had mixed per-type priorities. Saving aligns balances,
                      holdings, and transactions to the single primary data source selected below.
                    </Alert>
                  ) : null}

                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
                      Primary Data Source
                    </Typography>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: 'block', mb: 1.5 }}
                    >
                      Only one active data source drives balances, holdings, and transactions for
                      this account at a time.
                    </Typography>

                    <RadioGroup
                      aria-label="Primary Data Source"
                      value={selectedPrimarySource}
                      onChange={(e) =>
                        setSelectedPrimarySource(e.target.value as PrimaryDataSource)
                      }
                    >
                      <Stack spacing={1}>
                        {availableSources.map((src) => {
                          const badge = formatPrimarySourceBadge(src);
                          const feed = linkedFeeds.find((f) => f.provider === src);
                          const isSelected = selectedPrimarySource === src;
                          const desc =
                            src === 'manual'
                              ? 'Manual balance updates and CSV history only (automated feeds paused).'
                              : src === 'document'
                                ? 'Created from parsed tax PDFs with no live Wealth feed.'
                                : `Synced feed: ${feed?.account_name || feed?.external_account_id || badge.label}${
                                    feed?.account_number_last4
                                      ? ` (****${feed.account_number_last4})`
                                      : ''
                                  }${
                                    feed?.raw_balance_cents !== null &&
                                    feed?.raw_balance_cents !== undefined
                                      ? ` · ${formatNativeOrUsd(feed.raw_balance_cents, feed.currency)}`
                                      : ''
                                  }`;
                          return (
                            <Box
                              key={src}
                              sx={{
                                p: 1.5,
                                borderRadius: 1.5,
                                border: 1,
                                borderColor: isSelected ? 'primary.main' : 'divider',
                                bgcolor: isSelected ? 'action.selected' : 'background.paper',
                              }}
                            >
                              <FormControlLabel
                                value={src}
                                disabled={saving}
                                control={
                                  <Radio
                                    size="small"
                                    slotProps={{
                                      input: {
                                        'data-testid': `primary-source-radio-${src}`,
                                      } as React.InputHTMLAttributes<HTMLInputElement>,
                                    }}
                                  />
                                }
                                label={
                                  <Box>
                                    <Stack
                                      direction="row"
                                      spacing={1}
                                      sx={{ alignItems: 'center' }}
                                    >
                                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                        {badge.label}
                                      </Typography>
                                      {isSelected ? (
                                        <Chip label="Active" color="primary" size="small" />
                                      ) : null}
                                    </Stack>
                                    <Typography variant="caption" color="text.secondary">
                                      {desc}
                                    </Typography>
                                  </Box>
                                }
                                sx={{ m: 0, alignItems: 'flex-start', width: '100%' }}
                              />
                            </Box>
                          );
                        })}
                      </Stack>
                    </RadioGroup>
                  </Box>

                  {linkedFeeds.length > 0 ? (
                    <>
                      <Divider />
                      <Stack spacing={1.5}>
                        <Box>
                          <Typography variant="subtitle2">Linked Provider Feeds</Typography>
                          <Typography variant="caption" color="text.secondary">
                            Re-link a feed to merge it into a different account, or ignore it to
                            detach it from this account.
                          </Typography>
                        </Box>

                        {linkedFeeds.map((feed) => {
                          const busy = feedBusyId === feed.id;
                          const targetVal = relinkTargets[feed.id] ?? '';
                          const otherAccounts = allActiveAccounts.filter(
                            (a) => a.id !== account.id,
                          );
                          return (
                            <Box
                              key={feed.id}
                              sx={{
                                p: 1.5,
                                borderRadius: 1.5,
                                border: 1,
                                borderColor: 'divider',
                              }}
                            >
                              <Stack spacing={1.25}>
                                <Stack
                                  direction="row"
                                  spacing={1}
                                  sx={{
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    flexWrap: 'wrap',
                                  }}
                                >
                                  <Box>
                                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                      {feed.provider === 'snaptrade' ? 'SnapTrade' : 'SimpleFIN'} ·{' '}
                                      {feed.account_name || feed.external_account_id}
                                    </Typography>
                                    <Typography variant="caption" color="text.secondary">
                                      {feed.institution_name || 'Unknown institution'}
                                      {feed.account_number_last4
                                        ? ` · ****${feed.account_number_last4}`
                                        : ''}
                                      {feed.raw_balance_cents !== null
                                        ? ` · ${formatNativeOrUsd(feed.raw_balance_cents, feed.currency)}`
                                        : ''}
                                    </Typography>
                                  </Box>
                                  <Button
                                    type="button"
                                    size="small"
                                    color="inherit"
                                    disabled={busy || saving}
                                    onClick={() => {
                                      void handleIgnoreFeed(feed);
                                    }}
                                  >
                                    Ignore
                                  </Button>
                                </Stack>

                                {otherAccounts.length > 0 ? (
                                  <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                                    <FormControl size="small" fullWidth>
                                      <InputLabel id={`drawer-relink-label-${feed.id}`}>
                                        Re-link to Account
                                      </InputLabel>
                                      <Select<string>
                                        labelId={`drawer-relink-label-${feed.id}`}
                                        id={`drawer-relink-select-${feed.id}`}
                                        label="Re-link to Account"
                                        value={targetVal}
                                        disabled={busy || saving}
                                        onChange={(e) =>
                                          setRelinkTargets((prev) => ({
                                            ...prev,
                                            [feed.id]: String(e.target.value),
                                          }))
                                        }
                                      >
                                        {otherAccounts.map((opt) => (
                                          <MenuItem key={opt.id} value={String(opt.id)}>
                                            {formatCanonicalAccountOption(opt, ownerLabels)}
                                          </MenuItem>
                                        ))}
                                      </Select>
                                    </FormControl>
                                    <Button
                                      type="button"
                                      size="small"
                                      variant="outlined"
                                      disabled={busy || saving || !targetVal}
                                      data-testid={`relink-btn-${feed.id}`}
                                      onClick={() => handleRequestRelink(feed)}
                                      sx={{ flexShrink: 0 }}
                                    >
                                      Re-link
                                    </Button>
                                  </Stack>
                                ) : null}
                              </Stack>
                            </Box>
                          );
                        })}
                      </Stack>
                    </>
                  ) : null}
                </>
              )}
            </Stack>
          </Box>

          {/* Footer */}
          <Box
            sx={{
              px: 2.5,
              py: 1.5,
              borderTop: 1,
              borderColor: 'divider',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 1.5,
              flexWrap: 'wrap',
            }}
          >
            <Button
              type="button"
              size="small"
              color="error"
              variant="outlined"
              startIcon={<DeleteOutlinedIcon fontSize="small" />}
              disabled={saving}
              data-testid="drawer-remove-account-btn"
              onClick={() => onRequestRemove(account)}
            >
              Remove Account…
            </Button>
            <Stack direction="row" spacing={1}>
              <Button type="button" size="small" onClick={onClose} disabled={saving}>
                Cancel
              </Button>
              <Button
                type="submit"
                size="small"
                variant="contained"
                disabled={saving}
                data-testid="drawer-save-account-btn"
              >
                {saving ? 'Saving...' : 'Save Changes'}
              </Button>
            </Stack>
          </Box>
        </Box>
      </Drawer>

      {/* Confirm Merge Dialog */}
      <Dialog
        open={Boolean(pendingMerge)}
        onClose={() => {
          if (!merging) {
            setPendingMerge(null);
            setMergeError(null);
          }
        }}
        maxWidth="sm"
        fullWidth
        aria-labelledby="drawer-confirm-merge-title"
        data-testid="confirm-merge-dialog"
      >
        <DialogTitle id="drawer-confirm-merge-title">
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <WarningAmberIcon color="warning" />
            <span>Confirm Account Merge?</span>
          </Stack>
        </DialogTitle>
        <DialogContent dividers>
          {pendingMerge ? (
            <Stack spacing={1.5}>
              <Typography variant="body2">
                Moving{' '}
                <Box component="span" sx={{ fontWeight: 700 }}>
                  {pendingMerge.feed.account_name || pendingMerge.feed.external_account_id}
                </Box>{' '}
                from{' '}
                <Box component="span" sx={{ fontWeight: 700 }}>
                  {account.account_label}
                </Box>{' '}
                into{' '}
                <Box component="span" sx={{ fontWeight: 700 }}>
                  {activeAccountById.get(pendingMerge.targetAccountId)?.account_label ||
                    `Account #${pendingMerge.targetAccountId}`}
                </Box>{' '}
                will merge all balance snapshots, holdings, transactions, and linked tax documents
                into the target account and deactivate the source account to prevent
                double-counting.
              </Typography>
              {mergeError ? (
                <Alert severity="error" role="alert" data-testid="confirm-merge-error">
                  {mergeError}
                </Alert>
              ) : null}
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button
            type="button"
            disabled={merging}
            onClick={() => {
              setPendingMerge(null);
              setMergeError(null);
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="contained"
            color="warning"
            disabled={merging}
            data-testid="confirm-merge-submit-btn"
            onClick={() => {
              void handleConfirmMerge();
            }}
          >
            {merging ? 'Merging...' : 'Confirm Merge'}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
