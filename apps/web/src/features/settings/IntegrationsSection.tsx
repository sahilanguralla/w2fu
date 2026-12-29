import AddLinkIcon from '@mui/icons-material/AddLink';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import LinkOffIcon from '@mui/icons-material/LinkOff';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import SyncIcon from '@mui/icons-material/Sync';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import LinearProgress from '@mui/material/LinearProgress';
import Link from '@mui/material/Link';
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
import type {
  AccountRecord,
  OwnerRole,
  SourcePriority,
  WealthConnectionRecord,
  WealthConnectionsResponse,
  WealthProviderAccountWithAccount,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  claimSimpleFinConnection,
  createSnapTradePortalUrl,
  deleteWealthConnection,
  getErrorMessage,
  getWealthConnections,
  linkWealthProviderAccount,
  type OwnerLabels,
  registerSnapTradeConnection,
  triggerWealthSync,
  updateWealthAccountSettings,
} from '../../api/client';
import { ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import { formatCurrency, formatTimestamp } from '../../shared/formatters';

export interface IntegrationsSummary {
  connectionCount: number;
  pendingReviewCount: number;
}

export interface IntegrationsSectionProps {
  ownerLabels: OwnerLabels;
  accounts: AccountRecord[];
  onAccountsChanged?: () => void | Promise<void>;
  onSummaryChange?: (summary: IntegrationsSummary) => void;
}

interface BannerState {
  type: 'error' | 'success' | 'warning' | 'info';
  text: string;
}

interface PendingMergeState {
  providerAccount: WealthProviderAccountWithAccount;
  targetAccountId: number;
}

const PRIORITY_OPTIONS: { value: SourcePriority; label: string }[] = [
  { value: 'snaptrade_first', label: 'SnapTrade First' },
  { value: 'simplefin_first', label: 'SimpleFIN First' },
  { value: 'manual_only', label: 'Manual Only' },
];

const CONNECTION_STATUS_COLORS: Record<
  WealthConnectionRecord['status'],
  'success' | 'error' | 'default'
> = {
  active: 'success',
  error: 'error',
  disabled: 'default',
};

function formatAccountBalance(cents: number | null | undefined, currency: string): string {
  if (cents === null || cents === undefined || Number.isNaN(Number(cents))) {
    return '—';
  }
  const code = (currency || 'USD').toUpperCase();
  if (code === 'USD') {
    return formatCurrency(cents);
  }
  const num = Number(cents) / 100;
  const formatted = Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return num < 0 ? `-${code} ${formatted}` : `${code} ${formatted}`;
}

function getSafeHttpsUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatCanonicalAccountOption(acct: AccountRecord, ownerLabels: OwnerLabels): string {
  const mask = acct.account_last4 ? ` · ****${acct.account_last4}` : '';
  const owner = ownerLabels[acct.owner] || acct.owner;
  return `${acct.account_label} (${acct.institution}${mask} · ${owner})`;
}

export default function IntegrationsSection({
  ownerLabels,
  accounts,
  onAccountsChanged,
  onSummaryChange,
}: IntegrationsSectionProps) {
  const [data, setData] = useState<WealthConnectionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);

  // SimpleFIN claim form (never persisted; Setup Token cleared immediately on submit)
  const [sfLabel, setSfLabel] = useState('');
  const [sfOwner, setSfOwner] = useState<OwnerRole>('joint');
  const [sfSetupToken, setSfSetupToken] = useState('');
  const [claimingSf, setClaimingSf] = useState(false);

  // SnapTrade register form
  const [stLabel, setStLabel] = useState('');
  const [stOwner, setStOwner] = useState<OwnerRole>('user');
  const [registeringSt, setRegisteringSt] = useState(false);
  const [portalFallbackLink, setPortalFallbackLink] = useState<{
    connectionLabel: string;
    url: string;
  } | null>(null);

  // Per-row action busy states
  const [syncingConnId, setSyncingConnId] = useState<number | null>(null);
  const [openingPortalId, setOpeningPortalId] = useState<number | null>(null);
  const [linkingProviderAcctId, setLinkingProviderAcctId] = useState<number | null>(null);
  const [savingPriorityKey, setSavingPriorityKey] = useState<string | null>(null);

  // Provider account target picker selections
  const [selectedTargets, setSelectedTargets] = useState<Record<number, string>>({});

  // Merge confirmation dialog state
  const [pendingMerge, setPendingMerge] = useState<PendingMergeState | null>(null);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  // Disconnect confirmation dialog state
  const [disconnectTarget, setDisconnectTarget] = useState<WealthConnectionRecord | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [allowForceLocalDelete, setAllowForceLocalDelete] = useState(false);

  const reportSummary = useCallback(
    (payload: WealthConnectionsResponse) => {
      onSummaryChange?.({
        connectionCount: payload.connections.length,
        pendingReviewCount: payload.pending_review_count,
      });
    },
    [onSummaryChange],
  );

  const loadConnections = useCallback(
    (): Promise<void> =>
      getWealthConnections()
        .then((res) => {
          setData(res);
          setLoadError(null);
          reportSummary(res);
        })
        .catch((err: unknown) => {
          const message = getErrorMessage(err, 'Failed to load wealth integrations.');
          setLoadError(message);
          setData((current) => {
            if (current !== null) {
              setBanner({ type: 'error', text: message });
            }
            return current;
          });
        })
        .finally(() => {
          setLoading(false);
        }),
    [reportSummary],
  );

  const refreshConnections = useCallback(async () => {
    setLoadError(null);
    await loadConnections();
  }, [loadConnections]);

  const handleRetryConnections = useCallback(async () => {
    setLoading(true);
    setBanner(null);
    setLoadError(null);
    await refreshConnections();
  }, [refreshConnections]);

  useEffect(() => {
    let cancelled = false;
    getWealthConnections()
      .then((res) => {
        if (!cancelled) {
          setData(res);
          setLoadError(null);
          reportSummary(res);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(getErrorMessage(err, 'Failed to load wealth integrations.'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [reportSummary]);

  const ownerOptions: { value: OwnerRole; label: string }[] = useMemo(
    () => [
      { value: 'user', label: ownerLabels.user || 'Primary' },
      { value: 'spouse', label: ownerLabels.spouse || 'Spouse' },
      { value: 'joint', label: ownerLabels.joint || 'Joint' },
    ],
    [ownerLabels],
  );

  const allCanonicalAccounts = useMemo(() => {
    const map = new Map<number, AccountRecord>();
    for (const acct of accounts) {
      map.set(acct.id, acct);
    }
    for (const pa of data?.provider_accounts ?? []) {
      if (pa.canonical_account) {
        map.set(pa.canonical_account.id, pa.canonical_account);
      }
    }
    return Array.from(map.values())
      .filter((acct) => acct.is_active)
      .sort((a, b) => a.account_label.localeCompare(b.account_label));
  }, [accounts, data?.provider_accounts]);

  const accountById = useMemo(
    () => new Map(allCanonicalAccounts.map((a) => [a.id, a])),
    [allCanonicalAccounts],
  );

  const providersByCanonicalId = useMemo(() => {
    const map = new Map<number, Set<string>>();
    for (const pa of data?.provider_accounts ?? []) {
      if (pa.canonical_account_id !== null && pa.sync_status === 'linked') {
        const set = map.get(pa.canonical_account_id) ?? new Set<string>();
        set.add(pa.provider);
        map.set(pa.canonical_account_id, set);
      }
    }
    return map;
  }, [data?.provider_accounts]);

  const simplefinConnections = useMemo(
    () => (data?.connections ?? []).filter((c) => c.provider === 'simplefin'),
    [data?.connections],
  );
  const snaptradeConnections = useMemo(
    () => (data?.connections ?? []).filter((c) => c.provider === 'snaptrade'),
    [data?.connections],
  );

  const wealthSyncEnabled = data?.wealth_sync_enabled ?? true;
  const encryptionKeyConfigured = data?.encryption_key_configured ?? false;
  const snaptradeConfigured = data?.snaptrade_configured ?? false;
  const defaultDailyLimit = data?.simplefin_daily_limit ?? 20;
  const providerAccounts = data?.provider_accounts ?? [];
  const pendingReviewCount = data?.pending_review_count ?? 0;
  const recentSyncRuns = data?.recent_sync_runs ?? [];

  async function handleClaimSimpleFin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = sfLabel.trim();
    const token = sfSetupToken.trim();
    // Clear the single-use Setup Token immediately on submission so it never lingers in state or DOM.
    setSfSetupToken('');
    if (!label || !token) {
      setBanner({
        type: 'error',
        text: 'Connection label and SimpleFIN Setup Token are required.',
      });
      return;
    }

    setClaimingSf(true);
    setBanner(null);
    try {
      const res = await claimSimpleFinConnection({
        label,
        default_owner: sfOwner,
        setup_token: token,
      });
      setSfLabel('');
      await refreshConnections();
      await onAccountsChanged?.();
      const warnCount = res.sync_result.warnings.length;
      setBanner({
        type: warnCount > 0 ? 'warning' : 'success',
        text: `Connected "${res.connection.label}" and synced ${res.sync_result.accounts_synced} account(s)${
          warnCount > 0 ? ` (${warnCount} warning(s))` : ''
        }.`,
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to claim SimpleFIN Setup Token.'),
      });
    } finally {
      setClaimingSf(false);
    }
  }

  async function handleRegisterSnapTrade(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = stLabel.trim();
    if (!label) {
      setBanner({ type: 'error', text: 'A label is required to register a SnapTrade user.' });
      return;
    }

    setRegisteringSt(true);
    setBanner(null);
    try {
      const res = await registerSnapTradeConnection({
        label,
        default_owner: stOwner,
      });
      setStLabel('');
      await refreshConnections();
      setBanner({
        type: 'success',
        text: `Registered SnapTrade user "${res.connection.label}". Click "Connect Brokerage" to authorize brokerages in read-only mode.`,
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to register SnapTrade user.'),
      });
    } finally {
      setRegisteringSt(false);
    }
  }

  async function handleOpenSnapTradePortal(conn: WealthConnectionRecord) {
    setOpeningPortalId(conn.id);
    setBanner(null);
    setPortalFallbackLink(null);
    try {
      const res = await createSnapTradePortalUrl(conn.id);
      const safeUrl = getSafeHttpsUrl(res.redirect_url);
      if (!safeUrl) {
        setBanner({
          type: 'error',
          text: 'Received an invalid SnapTrade portal URL (HTTPS required).',
        });
        return;
      }
      setPortalFallbackLink({ connectionLabel: conn.label, url: safeUrl });
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
      setBanner({
        type: 'info',
        text: `Opened SnapTrade read-only Connection Portal for "${conn.label}" in a new tab.`,
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to create SnapTrade Connection Portal link.'),
      });
    } finally {
      setOpeningPortalId(null);
    }
  }

  async function handleSyncConnection(conn: WealthConnectionRecord) {
    setSyncingConnId(conn.id);
    setBanner(null);
    try {
      const res = await triggerWealthSync({ connection_id: conn.id });
      await refreshConnections();
      await onAccountsChanged?.();
      const warningSuffix = res.warnings.length > 0 ? ` (${res.warnings.length} warning(s))` : '';
      setBanner({
        type: res.status === 'error' ? 'error' : res.status === 'partial' ? 'warning' : 'success',
        text: `Synced "${conn.label}": ${res.accounts_synced} account(s), ${res.holdings_synced} holding(s), ${res.transactions_synced} transaction(s)${warningSuffix}.`,
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, `Failed to sync "${conn.label}".`),
      });
    } finally {
      setSyncingConnId(null);
    }
  }

  function handleOpenDisconnectDialog(conn: WealthConnectionRecord) {
    setDisconnectTarget(conn);
    setDisconnectError(null);
    setAllowForceLocalDelete(false);
  }

  function handleCloseDisconnectDialog() {
    if (disconnecting) return;
    setDisconnectTarget(null);
    setDisconnectError(null);
    setAllowForceLocalDelete(false);
  }

  async function handleConfirmDisconnect(forceLocalDelete: boolean) {
    if (!disconnectTarget) return;
    const target = disconnectTarget;
    setDisconnecting(true);
    setDisconnectError(null);
    setBanner(null);
    try {
      const res = await deleteWealthConnection(
        target.id,
        forceLocalDelete ? { force_local_delete: true } : {},
      );
      setDisconnectTarget(null);
      setDisconnectError(null);
      setAllowForceLocalDelete(false);
      await refreshConnections();
      await onAccountsChanged?.();
      setBanner({
        type: 'success',
        text:
          target.provider === 'snaptrade' && !res.upstream_deleted
            ? `Locally disconnected "${target.label}". Canonical accounts and historical snapshots were preserved.`
            : `Disconnected "${target.label}". Canonical accounts and historical snapshots were preserved.`,
      });
    } catch (err: unknown) {
      const message = getErrorMessage(err, `Failed to disconnect "${target.label}".`);
      setDisconnectError(message);
      if (target.provider === 'snaptrade' && !forceLocalDelete) {
        setAllowForceLocalDelete(true);
      }
    } finally {
      setDisconnecting(false);
    }
  }

  async function executeProviderLink(
    pa: WealthProviderAccountWithAccount,
    action: 'link_existing' | 'create_new' | 'ignore',
    canonicalAccountId?: number,
    confirmMerge?: boolean,
  ) {
    setLinkingProviderAcctId(pa.id);
    setBanner(null);
    if (confirmMerge) {
      setMergeError(null);
    }
    try {
      await linkWealthProviderAccount(pa.id, {
        action,
        canonical_account_id: canonicalAccountId,
        confirm_merge: confirmMerge,
      });
      setPendingMerge(null);
      setMergeError(null);
      await refreshConnections();
      await onAccountsChanged?.();
      const actionDesc =
        action === 'ignore'
          ? `Ignored "${pa.account_name}".`
          : action === 'create_new'
            ? `Kept "${pa.account_name}" as a separate account.`
            : confirmMerge
              ? `Merged "${pa.account_name}" into the selected account.`
              : `Linked "${pa.account_name}".`;
      setBanner({ type: 'success', text: actionDesc });
    } catch (err: unknown) {
      const message = getErrorMessage(err, 'Failed to update provider account link.');
      if (confirmMerge) {
        setMergeError(message);
      } else {
        setBanner({ type: 'error', text: message });
      }
    } finally {
      setLinkingProviderAcctId(null);
    }
  }

  function handleCloseMergeDialog() {
    if (merging) return;
    setPendingMerge(null);
    setMergeError(null);
  }

  function handleRequestLinkExisting(pa: WealthProviderAccountWithAccount) {
    const rawTarget =
      selectedTargets[pa.id] ??
      (pa.canonical_account_id !== null ? String(pa.canonical_account_id) : '');
    const targetId = Number(rawTarget);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      setBanner({ type: 'error', text: 'Select a target account first.' });
      return;
    }
    // Re-linking an already-linked provider account onto a different canonical account requires merge confirmation.
    if (pa.canonical_account_id !== null && targetId !== pa.canonical_account_id) {
      setMergeError(null);
      setPendingMerge({ providerAccount: pa, targetAccountId: targetId });
      return;
    }
    void executeProviderLink(pa, 'link_existing', targetId, false);
  }

  async function handleConfirmMerge() {
    if (!pendingMerge) return;
    setMerging(true);
    try {
      await executeProviderLink(
        pendingMerge.providerAccount,
        'link_existing',
        pendingMerge.targetAccountId,
        true,
      );
    } finally {
      setMerging(false);
    }
  }

  async function handlePriorityChange(
    accountId: number,
    field: 'balance_source_priority' | 'holdings_source_priority' | 'transactions_source_priority',
    value: SourcePriority,
  ) {
    const key = `${accountId}:${field}`;
    setSavingPriorityKey(key);
    setBanner(null);
    try {
      await updateWealthAccountSettings(accountId, { [field]: value });
      await refreshConnections();
      await onAccountsChanged?.();
      setBanner({ type: 'success', text: 'Updated account source priority.' });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to update account source priority.'),
      });
    } finally {
      setSavingPriorityKey(null);
    }
  }

  async function handleActiveSourceChange(accountId: number, value: SourcePriority) {
    const key = `${accountId}:all`;
    setSavingPriorityKey(key);
    setBanner(null);
    try {
      await updateWealthAccountSettings(accountId, {
        balance_source_priority: value,
        holdings_source_priority: value,
        transactions_source_priority: value,
      });
      await refreshConnections();
      await onAccountsChanged?.();
      const label =
        value === 'snaptrade_first'
          ? 'SnapTrade'
          : value === 'simplefin_first'
            ? 'SimpleFIN'
            : 'Manual only';
      setBanner({ type: 'success', text: `Switched active source to ${label}.` });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to switch active account source.'),
      });
    } finally {
      setSavingPriorityKey(null);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardContent>
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', py: 2 }}>
            <CircularProgress size={20} />
            <Typography variant="body2" color="text.secondary">
              Loading wealth integrations...
            </Typography>
          </Stack>
        </CardContent>
      </Card>
    );
  }

  if (data === null) {
    return (
      <Stack component="section" spacing={2.5} aria-labelledby="settings-integrations-heading">
        <Typography id="settings-integrations-heading" variant="h6">
          Wealth Integrations &amp; Account Linking
        </Typography>
        <Alert
          severity="error"
          role="alert"
          data-testid="integrations-load-error"
          action={
            <Button
              type="button"
              color="inherit"
              size="small"
              data-testid="integrations-retry-btn"
              onClick={() => {
                void handleRetryConnections();
              }}
            >
              Retry
            </Button>
          }
        >
          {loadError || 'Failed to load wealth integrations.'}
        </Alert>
      </Stack>
    );
  }

  return (
    <Stack component="section" spacing={2.5} aria-labelledby="settings-integrations-heading">
      <Typography id="settings-integrations-heading" variant="h6">
        Wealth Integrations &amp; Account Linking
      </Typography>

      {banner ? (
        <Alert severity={banner.type} onClose={() => setBanner(null)} role="status">
          {banner.text}
        </Alert>
      ) : null}

      {!wealthSyncEnabled ? (
        <Alert severity="warning">
          Outbound wealth syncing is disabled (<code>WEALTH_SYNC_ENABLED=false</code>). Manual
          accounts and valuations remain available.
        </Alert>
      ) : null}

      {!encryptionKeyConfigured ? (
        <Alert severity="warning">
          <code>WEALTH_ENCRYPTION_KEY</code> is not configured or invalid in <code>.env</code>. Set
          a 32-byte key (64 hex chars or 44-char base64) to encrypt SimpleFIN Access URLs and
          SnapTrade user secrets at rest.
        </Alert>
      ) : null}

      {/* SimpleFIN Bridge Card */}
      <Card aria-labelledby="simplefin-heading">
        <CardHeader
          title={
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
                flexWrap: 'wrap',
              }}
            >
              <Typography id="simplefin-heading" variant="subtitle1">
                SimpleFIN Bridge
              </Typography>
              <StatusChip
                label={`${simplefinConnections.length} connection${
                  simplefinConnections.length === 1 ? '' : 's'
                }`}
                color={simplefinConnections.length > 0 ? 'success' : 'default'}
              />
            </Box>
          }
          subheader="Banks, credit cards, cash accounts, 401(k)s, and loans (capped at 20 requests/day per connection)"
          sx={{ pb: 1 }}
        />
        <Divider />
        <CardContent>
          <Stack spacing={2.5}>
            <Box component="form" onSubmit={handleClaimSimpleFin}>
              <Stack spacing={1.5}>
                <Box
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: { xs: '1fr', md: '1fr 180px 1.4fr' },
                    gap: 1.5,
                    alignItems: 'start',
                  }}
                >
                  <TextField
                    id="sf-label"
                    label="Connection Label"
                    placeholder="e.g. Household Bridge"
                    value={sfLabel}
                    onChange={(e) => setSfLabel(e.target.value)}
                    disabled={claimingSf}
                    size="small"
                    fullWidth
                  />
                  <FormControl size="small" fullWidth>
                    <InputLabel id="sf-owner-label">Default Owner</InputLabel>
                    <Select<OwnerRole>
                      labelId="sf-owner-label"
                      id="sf-owner"
                      label="Default Owner"
                      value={sfOwner}
                      onChange={(e) => setSfOwner(e.target.value)}
                      disabled={claimingSf}
                    >
                      {ownerOptions.map((opt) => (
                        <MenuItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                  <TextField
                    id="sf-setup-token"
                    label="Setup Token"
                    type="password"
                    placeholder="Paste one-time SimpleFIN Setup Token"
                    value={sfSetupToken}
                    onChange={(e) => setSfSetupToken(e.target.value)}
                    disabled={claimingSf}
                    size="small"
                    fullWidth
                    slotProps={{ htmlInput: { autoComplete: 'off' } }}
                  />
                </Box>
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 1.5,
                    flexWrap: 'wrap',
                  }}
                >
                  <Typography variant="caption" color="text.secondary">
                    Tokens are exchanged server-side against{' '}
                    {(
                      data?.simplefin_allowed_hosts ?? [
                        'bridge.simplefin.org',
                        'beta-bridge.simplefin.org',
                      ]
                    ).join(', ')}
                    , encrypted with AES-256-GCM, and cleared from this form immediately on submit.
                  </Typography>
                  <Button
                    type="submit"
                    variant="contained"
                    size="small"
                    startIcon={<AddLinkIcon />}
                    data-testid="simplefin-claim-btn"
                    disabled={claimingSf || !encryptionKeyConfigured || !wealthSyncEnabled}
                  >
                    {claimingSf ? 'Claiming...' : 'Claim & Connect SimpleFIN'}
                  </Button>
                </Box>
              </Stack>
            </Box>

            {simplefinConnections.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                No SimpleFIN Bridge connections yet.
              </Typography>
            ) : (
              <Stack spacing={1.5}>
                {simplefinConnections.map((conn) => {
                  const limit = conn.daily_request_limit ?? defaultDailyLimit;
                  const count = conn.requests_today_count ?? 0;
                  const pct = Math.min(100, limit > 0 ? (count / limit) * 100 : 0);
                  const meterColor: 'primary' | 'warning' | 'error' =
                    count >= limit - 2
                      ? 'error'
                      : count >= Math.floor(limit * 0.7)
                        ? 'warning'
                        : 'primary';
                  const isBusy = syncingConnId === conn.id;
                  return (
                    <Box
                      key={conn.id}
                      sx={{
                        p: 2,
                        border: 1,
                        borderColor: 'divider',
                        borderRadius: 1.5,
                      }}
                    >
                      <Stack spacing={1.25}>
                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 1.5,
                            flexWrap: 'wrap',
                          }}
                        >
                          <Stack
                            direction="row"
                            spacing={1}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <Typography variant="subtitle2">{conn.label}</Typography>
                            <Chip
                              size="small"
                              variant="outlined"
                              label={ownerLabels[conn.default_owner] || conn.default_owner}
                            />
                            <StatusChip
                              label={conn.status}
                              color={CONNECTION_STATUS_COLORS[conn.status]}
                            />
                            <Typography variant="caption" color="text.secondary">
                              Last sync: {formatTimestamp(conn.last_synced_at)}
                            </Typography>
                          </Stack>
                          <Stack direction="row" spacing={1}>
                            <Button
                              type="button"
                              variant="outlined"
                              size="small"
                              startIcon={<SyncIcon />}
                              disabled={isBusy || !wealthSyncEnabled}
                              onClick={() => handleSyncConnection(conn)}
                            >
                              {isBusy ? 'Syncing...' : 'Sync Now'}
                            </Button>
                            <Button
                              type="button"
                              variant="outlined"
                              color="error"
                              size="small"
                              startIcon={<LinkOffIcon />}
                              data-testid={`disconnect-connection-btn-${conn.id}`}
                              onClick={() => handleOpenDisconnectDialog(conn)}
                            >
                              Disconnect
                            </Button>
                          </Stack>
                        </Box>

                        <Box>
                          <Box
                            sx={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              mb: 0.5,
                            }}
                          >
                            <Typography variant="caption" color="text.secondary">
                              Daily API Quota
                            </Typography>
                            <Typography
                              variant="caption"
                              className="mono-value"
                              data-testid={`simplefin-quota-${conn.id}`}
                              sx={{ fontWeight: 700 }}
                            >
                              {count} / {limit} today
                            </Typography>
                          </Box>
                          <LinearProgress
                            variant="determinate"
                            value={pct}
                            color={meterColor}
                            aria-label={`SimpleFIN daily quota for ${conn.label}`}
                          />
                        </Box>

                        {conn.last_error ? (
                          <Alert severity="warning" variant="outlined">
                            {conn.last_error}
                          </Alert>
                        ) : null}
                      </Stack>
                    </Box>
                  );
                })}
              </Stack>
            )}
          </Stack>
        </CardContent>
      </Card>

      {/* SnapTrade Card */}
      <Card aria-labelledby="snaptrade-heading">
        <CardHeader
          title={
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
                flexWrap: 'wrap',
              }}
            >
              <Typography id="snaptrade-heading" variant="subtitle1">
                SnapTrade (Read-Only Brokerages)
              </Typography>
              <StatusChip
                label={snaptradeConfigured ? 'Configured (.env)' : 'Not Configured'}
                color={snaptradeConfigured ? 'success' : 'warning'}
                testId="snaptrade-env-status"
              />
            </Box>
          }
          subheader="Security-level brokerage holdings, positions, and investment activities (strictly read-only)"
          sx={{ pb: 1 }}
        />
        <Divider />
        <CardContent>
          <Stack spacing={2.5}>
            {!snaptradeConfigured ? (
              <Alert severity="info">
                Set <code>SNAPTRADE_CLIENT_ID</code> and <code>SNAPTRADE_CONSUMER_KEY</code> in your
                server <code>.env</code> file to enable SnapTrade brokerage linking.
              </Alert>
            ) : null}

            <Box component="form" onSubmit={handleRegisterSnapTrade}>
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: { xs: '1fr', md: '1fr 180px auto' },
                  gap: 1.5,
                  alignItems: 'center',
                }}
              >
                <TextField
                  id="st-label"
                  label="Household Member Label"
                  placeholder="e.g. Primary Brokerages"
                  value={stLabel}
                  onChange={(e) => setStLabel(e.target.value)}
                  disabled={registeringSt}
                  size="small"
                  fullWidth
                />
                <FormControl size="small" fullWidth>
                  <InputLabel id="st-owner-label">Default Owner</InputLabel>
                  <Select<OwnerRole>
                    labelId="st-owner-label"
                    id="st-owner"
                    label="Default Owner"
                    value={stOwner}
                    onChange={(e) => setStOwner(e.target.value)}
                    disabled={registeringSt}
                  >
                    {ownerOptions.map((opt) => (
                      <MenuItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
                <Button
                  type="submit"
                  variant="contained"
                  size="small"
                  disabled={registeringSt || !snaptradeConfigured || !encryptionKeyConfigured}
                >
                  {registeringSt ? 'Registering...' : 'Register SnapTrade User'}
                </Button>
              </Box>
            </Box>

            {portalFallbackLink ? (
              <Alert severity="info" onClose={() => setPortalFallbackLink(null)}>
                If your browser blocked the pop-up for {portalFallbackLink.connectionLabel},{' '}
                <Link
                  href={portalFallbackLink.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  underline="always"
                >
                  open the SnapTrade read-only portal here
                </Link>
                .
              </Alert>
            ) : null}

            {snaptradeConnections.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                No SnapTrade users registered yet.
              </Typography>
            ) : (
              <Stack spacing={1.5}>
                {snaptradeConnections.map((conn) => {
                  const isSyncing = syncingConnId === conn.id;
                  const isOpening = openingPortalId === conn.id;
                  return (
                    <Box
                      key={conn.id}
                      sx={{
                        p: 2,
                        border: 1,
                        borderColor: 'divider',
                        borderRadius: 1.5,
                      }}
                    >
                      <Stack spacing={1.25}>
                        <Box
                          sx={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 1.5,
                            flexWrap: 'wrap',
                          }}
                        >
                          <Stack
                            direction="row"
                            spacing={1}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <Typography variant="subtitle2">{conn.label}</Typography>
                            <Chip
                              size="small"
                              variant="outlined"
                              label={ownerLabels[conn.default_owner] || conn.default_owner}
                            />
                            <StatusChip
                              label={conn.status}
                              color={CONNECTION_STATUS_COLORS[conn.status]}
                            />
                            {conn.external_user_id ? (
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                className="mono-value"
                              >
                                {conn.external_user_id}
                              </Typography>
                            ) : null}
                            <Typography variant="caption" color="text.secondary">
                              Last sync: {formatTimestamp(conn.last_synced_at)}
                            </Typography>
                          </Stack>
                          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                            <Button
                              type="button"
                              variant="contained"
                              size="small"
                              startIcon={<OpenInNewIcon />}
                              data-testid={`snaptrade-connect-btn-${conn.id}`}
                              disabled={isOpening || !snaptradeConfigured || !wealthSyncEnabled}
                              onClick={() => handleOpenSnapTradePortal(conn)}
                            >
                              {isOpening ? 'Opening...' : 'Connect Brokerage'}
                            </Button>
                            <Button
                              type="button"
                              variant="outlined"
                              size="small"
                              startIcon={<SyncIcon />}
                              disabled={isSyncing || !wealthSyncEnabled}
                              onClick={() => handleSyncConnection(conn)}
                            >
                              {isSyncing ? 'Refreshing...' : 'Refresh Accounts'}
                            </Button>
                            <Button
                              type="button"
                              variant="outlined"
                              color="error"
                              size="small"
                              startIcon={<LinkOffIcon />}
                              data-testid={`disconnect-connection-btn-${conn.id}`}
                              onClick={() => handleOpenDisconnectDialog(conn)}
                            >
                              Disconnect
                            </Button>
                          </Stack>
                        </Box>
                        {conn.last_error ? (
                          <Alert severity="warning" variant="outlined">
                            {conn.last_error}
                          </Alert>
                        ) : null}
                      </Stack>
                    </Box>
                  );
                })}
              </Stack>
            )}
          </Stack>
        </CardContent>
      </Card>

      {/* Provider Account Mapping & Merge Review Table */}
      <Card aria-labelledby="provider-mapping-heading">
        <CardHeader
          title={
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
                flexWrap: 'wrap',
              }}
            >
              <Typography id="provider-mapping-heading" variant="subtitle1">
                Provider Account Mapping &amp; Merge Review
              </Typography>
              {pendingReviewCount > 0 ? (
                <StatusChip
                  label={`${pendingReviewCount} pending review`}
                  color="warning"
                  testId="pending-review-count-chip"
                />
              ) : (
                <StatusChip label="All reviewed" color="success" />
              )}
            </Box>
          }
          subheader="Link discovered SimpleFIN and SnapTrade accounts onto canonical accounts to prevent double-counting"
          sx={{ pb: 1 }}
        />
        <Divider />
        <ResponsiveTableBox>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Provider Account</TableCell>
                <TableCell align="right">Raw Balance</TableCell>
                <TableCell>Status</TableCell>
                <TableCell>Canonical Account &amp; Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {providerAccounts.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4}>
                    <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                      No provider accounts discovered yet. Connect SimpleFIN or SnapTrade and run a
                      sync to discover accounts.
                    </Typography>
                  </TableCell>
                </TableRow>
              ) : (
                providerAccounts.map((pa) => {
                  const busy = linkingProviderAcctId === pa.id;
                  const targetValue =
                    selectedTargets[pa.id] ??
                    (pa.canonical_account_id !== null ? String(pa.canonical_account_id) : '');
                  const targetChanged =
                    Boolean(targetValue) && Number(targetValue) !== pa.canonical_account_id;
                  const statusLabel =
                    pa.sync_status === 'pending_review'
                      ? 'Pending Review'
                      : pa.sync_status === 'ignored'
                        ? 'Ignored'
                        : 'Linked';
                  const statusColor: 'warning' | 'default' | 'success' =
                    pa.sync_status === 'pending_review'
                      ? 'warning'
                      : pa.sync_status === 'ignored'
                        ? 'default'
                        : 'success';
                  return (
                    <TableRow key={pa.id}>
                      <TableCell>
                        <Stack spacing={0.25}>
                          <Stack
                            direction="row"
                            spacing={0.75}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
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
                            {pa.account_type_raw ? ` · ${pa.account_type_raw}` : ''}
                            {pa.currency && pa.currency.toUpperCase() !== 'USD'
                              ? ` · ${pa.currency.toUpperCase()}`
                              : ''}
                          </Typography>
                        </Stack>
                      </TableCell>
                      <TableCell align="right" className="mono-value">
                        {formatAccountBalance(pa.raw_balance_cents, pa.currency)}
                      </TableCell>
                      <TableCell>
                        <StatusChip
                          label={statusLabel}
                          color={statusColor}
                          testId={`provider-status-${pa.id}`}
                        />
                      </TableCell>
                      <TableCell>
                        <Stack spacing={1} sx={{ minWidth: 260 }}>
                          {pa.canonical_account ? (
                            <Typography variant="caption" color="text.secondary">
                              Current:{' '}
                              <Box component="span" sx={{ color: 'text.primary', fontWeight: 600 }}>
                                {pa.canonical_account.account_label}
                              </Box>
                              {pa.canonical_account.account_last4
                                ? ` (****${pa.canonical_account.account_last4})`
                                : ''}
                            </Typography>
                          ) : null}
                          <Stack
                            direction="row"
                            spacing={1}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <FormControl size="small" sx={{ minWidth: 200, flex: 1 }}>
                              <InputLabel id={`relink-select-label-${pa.id}`}>
                                Target Account
                              </InputLabel>
                              <Select<string>
                                labelId={`relink-select-label-${pa.id}`}
                                id={`relink-select-${pa.id}`}
                                label="Target Account"
                                value={targetValue}
                                disabled={busy}
                                onChange={(e) =>
                                  setSelectedTargets((prev) => ({
                                    ...prev,
                                    [pa.id]: String(e.target.value),
                                  }))
                                }
                              >
                                {allCanonicalAccounts.map((acct) => (
                                  <MenuItem key={acct.id} value={String(acct.id)}>
                                    {formatCanonicalAccountOption(acct, ownerLabels)}
                                  </MenuItem>
                                ))}
                              </Select>
                            </FormControl>

                            {pa.sync_status === 'pending_review' ? (
                              <>
                                <Button
                                  type="button"
                                  size="small"
                                  variant="contained"
                                  disabled={busy || !targetValue}
                                  data-testid={`merge-existing-btn-${pa.id}`}
                                  onClick={() => handleRequestLinkExisting(pa)}
                                >
                                  Merge with Existing
                                </Button>
                                <Button
                                  type="button"
                                  size="small"
                                  variant="outlined"
                                  disabled={busy}
                                  onClick={() => {
                                    void executeProviderLink(pa, 'create_new');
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
                                    void executeProviderLink(pa, 'ignore');
                                  }}
                                >
                                  Ignore
                                </Button>
                              </>
                            ) : pa.sync_status === 'linked' ? (
                              <>
                                <Button
                                  type="button"
                                  size="small"
                                  variant="outlined"
                                  disabled={busy || !targetChanged}
                                  data-testid={`relink-btn-${pa.id}`}
                                  onClick={() => handleRequestLinkExisting(pa)}
                                >
                                  Re-link
                                </Button>
                                <Button
                                  type="button"
                                  size="small"
                                  color="inherit"
                                  disabled={busy}
                                  onClick={() => {
                                    void executeProviderLink(pa, 'ignore');
                                  }}
                                >
                                  Ignore
                                </Button>
                              </>
                            ) : (
                              <>
                                <Button
                                  type="button"
                                  size="small"
                                  variant="outlined"
                                  disabled={busy || !targetValue}
                                  onClick={() => handleRequestLinkExisting(pa)}
                                >
                                  Link Existing
                                </Button>
                                <Button
                                  type="button"
                                  size="small"
                                  variant="outlined"
                                  disabled={busy}
                                  onClick={() => {
                                    void executeProviderLink(pa, 'create_new');
                                  }}
                                >
                                  Create Account
                                </Button>
                              </>
                            )}
                          </Stack>
                        </Stack>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </ResponsiveTableBox>
      </Card>

      {/* Per-Account Source Priority Selectors */}
      <Card aria-labelledby="source-priority-heading">
        <CardHeader
          title={
            <Typography id="source-priority-heading" variant="subtitle1">
              Per-Account Source Priority
            </Typography>
          }
          subheader="Choose the single active source (or fine-tune per data type) when multiple providers link to an account"
          sx={{ pb: 1 }}
        />
        <Divider />
        <ResponsiveTableBox>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Account</TableCell>
                <TableCell>Active Source</TableCell>
                <TableCell>Balance Priority</TableCell>
                <TableCell>Holdings Priority</TableCell>
                <TableCell>Transactions Priority</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {(() => {
                const priorityAccounts = allCanonicalAccounts.filter(
                  (acct) => providersByCanonicalId.has(acct.id) || acct.source_kind !== 'document',
                );
                if (priorityAccounts.length === 0) {
                  return (
                    <TableRow>
                      <TableCell colSpan={5}>
                        <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                          No wealth accounts yet.
                        </Typography>
                      </TableCell>
                    </TableRow>
                  );
                }
                return priorityAccounts.map((acct) => {
                  const linkedProviders = Array.from(providersByCanonicalId.get(acct.id) ?? []);
                  const balP = acct.balance_source_priority ?? 'snaptrade_first';
                  const holdP = acct.holdings_source_priority ?? 'snaptrade_first';
                  const txP = acct.transactions_source_priority ?? 'snaptrade_first';
                  const unifiedSource: SourcePriority | 'custom' =
                    balP === holdP && balP === txP ? balP : 'custom';
                  const isSavingAll = savingPriorityKey === `${acct.id}:all`;
                  return (
                    <TableRow key={acct.id}>
                      <TableCell>
                        <Stack spacing={0.25}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {acct.account_label}
                          </Typography>
                          <Stack
                            direction="row"
                            spacing={0.5}
                            useFlexGap
                            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                          >
                            <Typography variant="caption" color="text.secondary">
                              {acct.institution}
                              {acct.account_last4 ? ` · ****${acct.account_last4}` : ''} ·{' '}
                              {ownerLabels[acct.owner] || acct.owner}
                            </Typography>
                            {linkedProviders.map((prov) => (
                              <Chip
                                key={prov}
                                size="small"
                                variant="outlined"
                                label={prov === 'snaptrade' ? 'SnapTrade' : 'SimpleFIN'}
                              />
                            ))}
                          </Stack>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <Select<SourcePriority | 'custom'>
                          size="small"
                          id={`active-source-${acct.id}`}
                          aria-label={`Active source for ${acct.account_label}`}
                          value={unifiedSource}
                          disabled={isSavingAll}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === 'custom') return;
                            void handleActiveSourceChange(acct.id, val);
                          }}
                          sx={{ minWidth: 155 }}
                        >
                          {PRIORITY_OPTIONS.map((opt) => (
                            <MenuItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </MenuItem>
                          ))}
                          {unifiedSource === 'custom' ? (
                            <MenuItem value="custom" disabled>
                              Custom (mixed)
                            </MenuItem>
                          ) : null}
                        </Select>
                      </TableCell>
                      {(
                        [
                          'balance_source_priority',
                          'holdings_source_priority',
                          'transactions_source_priority',
                        ] as const
                      ).map((field) => {
                        const fieldLabel =
                          field === 'balance_source_priority'
                            ? 'Balance priority'
                            : field === 'holdings_source_priority'
                              ? 'Holdings priority'
                              : 'Transactions priority';
                        const val: SourcePriority = acct[field] ?? 'snaptrade_first';
                        const isSaving = savingPriorityKey === `${acct.id}:${field}` || isSavingAll;
                        return (
                          <TableCell key={field}>
                            <Select<SourcePriority>
                              size="small"
                              id={`priority-${acct.id}-${field}`}
                              aria-label={`${fieldLabel} for ${acct.account_label}`}
                              value={val}
                              disabled={isSaving}
                              onChange={(e) => {
                                void handlePriorityChange(acct.id, field, e.target.value);
                              }}
                              sx={{ minWidth: 155 }}
                            >
                              {PRIORITY_OPTIONS.map((opt) => (
                                <MenuItem key={opt.value} value={opt.value}>
                                  {opt.label}
                                </MenuItem>
                              ))}
                            </Select>
                          </TableCell>
                        );
                      })}
                    </TableRow>
                  );
                });
              })()}
            </TableBody>
          </Table>
        </ResponsiveTableBox>
      </Card>

      {/* Recent Sync Runs (Collapsed by default) */}
      {recentSyncRuns.length > 0 ? (
        <Accordion>
          <AccordionSummary expandIcon={<ExpandMoreIcon />}>
            <Typography variant="subtitle2">Recent Sync Runs ({recentSyncRuns.length})</Typography>
          </AccordionSummary>
          <AccordionDetails sx={{ p: 0 }}>
            <ResponsiveTableBox>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Started</TableCell>
                    <TableCell>Provider</TableCell>
                    <TableCell>Trigger</TableCell>
                    <TableCell>Status</TableCell>
                    <TableCell>Error</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {recentSyncRuns.map((run) => (
                    <TableRow key={run.id}>
                      <TableCell>{formatTimestamp(run.started_at)}</TableCell>
                      <TableCell>{run.provider}</TableCell>
                      <TableCell>{run.trigger}</TableCell>
                      <TableCell>
                        <StatusChip
                          label={run.status}
                          color={
                            run.status === 'success'
                              ? 'success'
                              : run.status === 'partial'
                                ? 'warning'
                                : run.status === 'error'
                                  ? 'error'
                                  : 'default'
                          }
                        />
                      </TableCell>
                      <TableCell>{run.error_message || '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ResponsiveTableBox>
          </AccordionDetails>
        </Accordion>
      ) : null}

      {/* Confirm Merge Dialog */}
      <Dialog
        open={Boolean(pendingMerge)}
        onClose={handleCloseMergeDialog}
        maxWidth="sm"
        fullWidth
        aria-labelledby="confirm-merge-dialog-title"
        data-testid="confirm-merge-dialog"
      >
        <DialogTitle id="confirm-merge-dialog-title">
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
                  {pendingMerge.providerAccount.account_name}
                </Box>{' '}
                from{' '}
                <Box component="span" sx={{ fontWeight: 700 }}>
                  {pendingMerge.providerAccount.canonical_account?.account_label ||
                    `Account #${pendingMerge.providerAccount.canonical_account_id}`}
                </Box>{' '}
                to{' '}
                <Box component="span" sx={{ fontWeight: 700 }}>
                  {accountById.get(pendingMerge.targetAccountId)?.account_label ||
                    `Account #${pendingMerge.targetAccountId}`}
                </Box>{' '}
                runs a transactional merge.
              </Typography>
              <Alert severity="warning">
                Non-overlapping balance snapshots, holdings, transactions, and linked tax documents
                will move to the target account, and the previous canonical account will be
                deactivated to prevent double-counting.
              </Alert>
              {mergeError ? (
                <Alert severity="error" role="alert" data-testid="confirm-merge-error">
                  {mergeError}
                </Alert>
              ) : null}
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions sx={{ px: 2.5, py: 1.5 }}>
          <Button
            type="button"
            variant="outlined"
            disabled={merging}
            onClick={handleCloseMergeDialog}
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

      {/* Disconnect Connection Dialog */}
      <Dialog
        open={Boolean(disconnectTarget)}
        onClose={handleCloseDisconnectDialog}
        maxWidth="sm"
        fullWidth
        aria-labelledby="disconnect-connection-dialog-title"
        data-testid="disconnect-connection-dialog"
      >
        <DialogTitle id="disconnect-connection-dialog-title">
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <WarningAmberIcon color="error" />
            <span>Disconnect {disconnectTarget?.label || 'Connection'}?</span>
          </Stack>
        </DialogTitle>
        <DialogContent dividers>
          {disconnectTarget ? (
            <Stack spacing={1.5}>
              <Alert severity="info">
                {disconnectTarget.provider === 'snaptrade'
                  ? 'w2fu will first delete this user upstream in SnapTrade to free your brokerage connection quota, then delete the encrypted credentials locally. Canonical accounts and historical balance snapshots are preserved.'
                  : 'This deletes the encrypted SimpleFIN Access URL and provider account links locally. Canonical accounts and historical balance snapshots are preserved.'}
              </Alert>
              {disconnectError ? (
                <Alert severity="error" role="alert" data-testid="disconnect-connection-error">
                  {disconnectError}
                  {allowForceLocalDelete
                    ? ' If API credentials were rotated or removed upstream, you can force local removal below.'
                    : ''}
                </Alert>
              ) : null}
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions sx={{ px: 2.5, py: 1.5 }}>
          <Button
            type="button"
            variant="outlined"
            disabled={disconnecting}
            onClick={handleCloseDisconnectDialog}
          >
            Cancel
          </Button>
          {allowForceLocalDelete ? (
            <Button
              type="button"
              variant="outlined"
              color="error"
              disabled={disconnecting}
              data-testid="force-local-delete-btn"
              onClick={() => {
                void handleConfirmDisconnect(true);
              }}
            >
              {disconnecting ? 'Removing...' : 'Force Local Disconnect'}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="contained"
            color="error"
            startIcon={<DeleteOutlinedIcon />}
            disabled={disconnecting}
            data-testid="confirm-disconnect-btn"
            onClick={() => {
              void handleConfirmDisconnect(false);
            }}
          >
            {disconnecting ? 'Disconnecting...' : 'Disconnect'}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
