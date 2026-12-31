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
  ActualBudgetConfigResponse,
  OwnerRole,
  WealthConnectionRecord,
  WealthConnectionsResponse,
  WealthSyncResult,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  claimSimpleFinConnection,
  createSnapTradePortalUrl,
  deleteActualBudgetConnection,
  deleteWealthConnection,
  getActualBudgetConfig,
  getErrorMessage,
  getWealthConnections,
  getWealthSyncStatus,
  type OwnerLabels,
  registerSnapTradeConnection,
  saveActualBudgetConfig,
  syncActualBudgetRules,
  triggerWealthSync,
} from '../../api/client';
import { ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import { formatTimestamp } from '../../shared/formatters';

export interface IntegrationsSummary {
  connectionCount: number;
  pendingReviewCount: number;
}

export interface IntegrationsSectionProps {
  ownerLabels: OwnerLabels;
  onNavigateAccounts?: () => void;
  onAccountsChanged?: () => void | Promise<void>;
  onSummaryChange?: (summary: IntegrationsSummary) => void;
}

interface BannerState {
  type: 'error' | 'success' | 'warning' | 'info';
  text: string;
}

const CONNECTION_STATUS_COLORS: Record<
  WealthConnectionRecord['status'],
  'success' | 'error' | 'default'
> = {
  active: 'success',
  error: 'error',
  disabled: 'default',
};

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

export default function IntegrationsSection({
  ownerLabels,
  onNavigateAccounts,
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

  // Disconnect confirmation dialog state
  const [disconnectTarget, setDisconnectTarget] = useState<WealthConnectionRecord | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [allowForceLocalDelete, setAllowForceLocalDelete] = useState(false);

  // Actual Budget (read-only categorization rules) state
  const [actualConfig, setActualConfig] = useState<ActualBudgetConfigResponse | null>(null);
  const [actualLabel, setActualLabel] = useState('Actual Budget');
  const [actualServerUrl, setActualServerUrl] = useState('');
  const [actualServerPassword, setActualServerPassword] = useState('');
  const [actualSyncId, setActualSyncId] = useState('');
  const [actualEncryptionPassword, setActualEncryptionPassword] = useState('');
  const [savingActual, setSavingActual] = useState(false);
  const [syncingActual, setSyncingActual] = useState(false);
  const [deletingActual, setDeletingActual] = useState(false);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pollSyncJobToCompletion = useCallback(async (jobId: string): Promise<WealthSyncResult> => {
    const maxPolls = 120;
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      if (!mountedRef.current) {
        throw new Error('Sync polling cancelled');
      }
      const { job } = await getWealthSyncStatus(jobId);
      if (job && job.status !== 'running') {
        if (job.result) {
          return job.result;
        }
        throw new Error(job.error || 'Background sync failed.');
      }
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 2000);
      });
    }
    throw new Error('Sync is still running in the background; check Recent Sync Runs shortly.');
  }, []);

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
          const message = getErrorMessage(err, 'Failed to load provider connections.');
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

  const loadActualConfig = useCallback(async () => {
    try {
      const cfg = await getActualBudgetConfig();
      if (!mountedRef.current) return;
      setActualConfig(cfg);
      if (cfg.connection) {
        setActualLabel(cfg.connection.label || 'Actual Budget');
        setActualServerUrl(cfg.connection.server_url || '');
        setActualSyncId(cfg.connection.budget_sync_id || '');
      }
    } catch {
      // Non-fatal if spends endpoint is unavailable in a stubbed test harness
    }
  }, []);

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
          setLoadError(getErrorMessage(err, 'Failed to load provider connections.'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    getActualBudgetConfig()
      .then((cfg) => {
        if (cancelled) return;
        setActualConfig(cfg);
        if (cfg.connection) {
          setActualLabel(cfg.connection.label || 'Actual Budget');
          setActualServerUrl(cfg.connection.server_url || '');
          setActualSyncId(cfg.connection.budget_sync_id || '');
        }
      })
      .catch(() => {
        // Non-fatal if spends endpoint is unavailable in a stubbed test harness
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
        async: true,
      });
      setSfLabel('');
      let syncResult: WealthSyncResult;
      if ('sync_job' in res) {
        setBanner({
          type: 'info',
          text: `Connected "${res.connection.label}". Initial sync running in background...`,
        });
        syncResult = await pollSyncJobToCompletion(res.sync_job.job_id);
      } else {
        syncResult = res.sync_result;
      }
      if (!mountedRef.current) return;
      await refreshConnections();
      await onAccountsChanged?.();
      const warnCount = syncResult.warnings.length;
      setBanner({
        type: warnCount > 0 ? 'warning' : 'success',
        text: `Connected "${res.connection.label}" and synced ${syncResult.accounts_synced} account(s)${
          warnCount > 0 ? ` (${warnCount} warning(s))` : ''
        }. Review or configure accounts in Settings → Accounts.`,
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
      const rawRes = await triggerWealthSync({ connection_id: conn.id, async: true });
      let res: WealthSyncResult;
      if ('job_id' in rawRes) {
        setBanner({
          type: 'info',
          text: `Syncing "${conn.label}" in background...`,
        });
        res = await pollSyncJobToCompletion(rawRes.job_id);
      } else {
        res = rawRes;
      }
      if (!mountedRef.current) return;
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

  async function handleSaveAndSyncActual(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = actualServerUrl.trim();
    const syncId = actualSyncId.trim();
    const password = actualServerPassword;
    const encPassword = actualEncryptionPassword;
    // Clear passwords from form state immediately on submit
    setActualServerPassword('');
    setActualEncryptionPassword('');

    if (!url || !syncId) {
      setBanner({
        type: 'error',
        text: 'Actual Budget Server URL and Budget Sync ID are required.',
      });
      return;
    }

    setSavingActual(true);
    setBanner(null);
    try {
      const res = await saveActualBudgetConfig({
        label: actualLabel.trim() || 'Actual Budget',
        server_url: url,
        ...(password ? { server_password: password } : {}),
        budget_sync_id: syncId,
        ...(encPassword ? { encryption_password: encPassword } : {}),
        sync_now: true,
      });
      await loadActualConfig();
      const sr = res.sync_result;
      setBanner({
        type: 'success',
        text: sr
          ? `Connected Actual Budget and synced ${sr.categories_synced} categories, ${sr.rules_synced} rules, and ${sr.payees_synced} payees (read-only).`
          : `Saved Actual Budget connection "${res.connection.label}".`,
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to connect and sync Actual Budget rules.'),
      });
      await loadActualConfig();
    } finally {
      setSavingActual(false);
    }
  }

  async function handleSyncActualNow() {
    setSyncingActual(true);
    setBanner(null);
    try {
      const res = await syncActualBudgetRules();
      await loadActualConfig();
      setBanner({
        type: 'success',
        text: `Synced Actual Budget rules: ${res.categories_synced} categories, ${res.rules_synced} rules, ${res.recategorized.updated_count} transaction(s) updated.`,
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to sync Actual Budget rules.'),
      });
      await loadActualConfig();
    } finally {
      setSyncingActual(false);
    }
  }

  async function handleDisconnectActual() {
    setDeletingActual(true);
    setBanner(null);
    try {
      const res = await deleteActualBudgetConnection();
      setActualServerUrl('');
      setActualSyncId('');
      setActualServerPassword('');
      setActualEncryptionPassword('');
      await loadActualConfig();
      setBanner({
        type: 'success',
        text:
          res.promoted_locked_categories_count > 0
            ? `Disconnected Actual Budget. Preserved ${res.promoted_locked_categories_count} manually locked category override(s) as custom categories.`
            : 'Disconnected Actual Budget and cleared synced rules.',
      });
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to disconnect Actual Budget.'),
      });
    } finally {
      setDeletingActual(false);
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

  if (loading) {
    return (
      <Card>
        <CardContent>
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', py: 2 }}>
            <CircularProgress size={20} />
            <Typography variant="body2" color="text.secondary">
              Loading provider connections...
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
          Provider Connections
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
          {loadError || 'Failed to load provider connections.'}
        </Alert>
      </Stack>
    );
  }

  return (
    <Stack component="section" spacing={2.5} aria-labelledby="settings-integrations-heading">
      <Stack
        direction={{ xs: 'column', sm: 'row' }}
        spacing={1.5}
        sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
      >
        <Box>
          <Typography id="settings-integrations-heading" variant="h6">
            Provider Connections
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Manage SimpleFIN Bridge and SnapTrade credentials, API quotas, and sync logs. All
            account configuration, duplicate review, and data source selection live in Settings →
            Accounts.
          </Typography>
        </Box>
        {onNavigateAccounts ? (
          <Button
            type="button"
            variant="outlined"
            size="small"
            data-testid="connections-go-to-accounts-btn"
            onClick={onNavigateAccounts}
            sx={{ flexShrink: 0 }}
          >
            {pendingReviewCount > 0
              ? `Review Accounts (${pendingReviewCount} pending)`
              : 'Manage Accounts'}
          </Button>
        ) : null}
      </Stack>

      {banner ? (
        <Alert severity={banner.type} onClose={() => setBanner(null)} role="status">
          {banner.text}
        </Alert>
      ) : null}

      {pendingReviewCount > 0 && onNavigateAccounts ? (
        <Alert
          severity="warning"
          data-testid="connections-pending-review-banner"
          action={
            <Button type="button" color="inherit" size="small" onClick={onNavigateAccounts}>
              Open Accounts
            </Button>
          }
        >
          {pendingReviewCount} discovered provider feed{pendingReviewCount === 1 ? '' : 's'}{' '}
          awaiting merge review in Settings → Accounts.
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

      {/* Actual Budget (Read-Only Categorization Rules) Card */}
      <Card aria-labelledby="actual-budget-heading" data-testid="actual-budget-card">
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
              <Typography id="actual-budget-heading" variant="subtitle1">
                Actual Budget (Categorization Rules)
              </Typography>
              <StatusChip
                label={
                  actualConfig?.connection
                    ? `${actualConfig.connection.rules_synced_count} rules synced`
                    : 'Not Connected'
                }
                color={
                  actualConfig?.connection
                    ? actualConfig.connection.status === 'active'
                      ? 'success'
                      : 'error'
                    : 'default'
                }
                testId="actual-budget-status-chip"
              />
            </Box>
          }
          subheader="Strictly read-only sync of categories, payees, and rules from your self-hosted Actual Budget server (never imports or mutates transactions)"
          sx={{ pb: 1 }}
        />
        <Divider />
        <CardContent>
          <Stack spacing={2.5}>
            <Box component="form" onSubmit={handleSaveAndSyncActual}>
              <Stack spacing={1.5}>
                <Box
                  sx={{
                    display: 'grid',
                    gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' },
                    gap: 1.5,
                  }}
                >
                  <TextField
                    id="actual-server-url"
                    label="Server URL"
                    placeholder="https://actual.example.com"
                    value={actualServerUrl}
                    onChange={(e) => setActualServerUrl(e.target.value)}
                    disabled={savingActual}
                    size="small"
                    fullWidth
                  />
                  <TextField
                    id="actual-sync-id"
                    label="Budget Sync ID"
                    placeholder="e.g. 1a2b3c4d-5e6f-..."
                    value={actualSyncId}
                    onChange={(e) => setActualSyncId(e.target.value)}
                    disabled={savingActual}
                    size="small"
                    fullWidth
                  />
                  <TextField
                    id="actual-server-password"
                    label={
                      actualConfig?.connection
                        ? 'Server Password (leave blank to keep existing)'
                        : 'Server Password'
                    }
                    type="password"
                    value={actualServerPassword}
                    onChange={(e) => setActualServerPassword(e.target.value)}
                    disabled={savingActual}
                    size="small"
                    fullWidth
                    slotProps={{ htmlInput: { autoComplete: 'off' } }}
                  />
                  <TextField
                    id="actual-encryption-password"
                    label="Budget Encryption Password (Optional)"
                    type="password"
                    value={actualEncryptionPassword}
                    onChange={(e) => setActualEncryptionPassword(e.target.value)}
                    disabled={savingActual}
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
                    Passwords are encrypted at rest with AES-256-GCM and never displayed back.
                    {actualConfig && !actualConfig.allow_http
                      ? ' HTTPS required (set ACTUAL_ALLOW_HTTP=true for local HTTP).'
                      : ''}
                  </Typography>
                  <Button
                    type="submit"
                    variant="contained"
                    size="small"
                    startIcon={<AddLinkIcon />}
                    data-testid="actual-connect-sync-btn"
                    disabled={savingActual || !encryptionKeyConfigured}
                  >
                    {savingActual ? 'Connecting & Syncing...' : 'Connect & Sync Rules'}
                  </Button>
                </Box>
              </Stack>
            </Box>

            {actualConfig?.connection ? (
              <Box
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
                      <Typography variant="subtitle2">{actualConfig.connection.label}</Typography>
                      <StatusChip
                        label={actualConfig.connection.status}
                        color={
                          actualConfig.connection.status === 'active'
                            ? 'success'
                            : actualConfig.connection.status === 'error'
                              ? 'error'
                              : 'default'
                        }
                      />
                      <Typography variant="caption" color="text.secondary">
                        {actualConfig.connection.categories_synced_count} categories ·{' '}
                        {actualConfig.connection.rules_synced_count} rules ·{' '}
                        {actualConfig.connection.payees_synced_count} payees
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        Last sync: {formatTimestamp(actualConfig.connection.last_synced_at)}
                      </Typography>
                    </Stack>
                    <Stack direction="row" spacing={1}>
                      <Button
                        type="button"
                        variant="outlined"
                        size="small"
                        startIcon={<SyncIcon />}
                        disabled={syncingActual || deletingActual}
                        data-testid="actual-sync-now-btn"
                        onClick={() => {
                          void handleSyncActualNow();
                        }}
                      >
                        {syncingActual ? 'Syncing...' : 'Sync Now'}
                      </Button>
                      <Button
                        type="button"
                        variant="outlined"
                        color="error"
                        size="small"
                        startIcon={<LinkOffIcon />}
                        disabled={deletingActual || syncingActual}
                        data-testid="actual-disconnect-btn"
                        onClick={() => {
                          void handleDisconnectActual();
                        }}
                      >
                        {deletingActual ? 'Disconnecting...' : 'Disconnect'}
                      </Button>
                    </Stack>
                  </Box>

                  {actualConfig.connection.last_error ? (
                    <Alert severity="warning" variant="outlined">
                      {actualConfig.connection.last_error}
                    </Alert>
                  ) : null}
                </Stack>
              </Box>
            ) : null}
          </Stack>
        </CardContent>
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
