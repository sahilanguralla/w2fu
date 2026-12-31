import AddIcon from '@mui/icons-material/Add';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import CloseIcon from '@mui/icons-material/Close';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import SyncIcon from '@mui/icons-material/Sync';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import FormControl from '@mui/material/FormControl';
import IconButton from '@mui/material/IconButton';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { SpendRulesResponse } from '@w2fu/shared';
import React, { useCallback, useEffect, useState } from 'react';
import {
  createSpendRule,
  deleteSpendRule,
  getErrorMessage,
  getSpendRules,
  recategorizeSpends,
  syncActualBudgetRules,
} from '../../api/client';
import { StatusChip } from '../../shared/components/UiPrimitives';
import { formatTimestamp } from '../../shared/formatters';
import { summarizeRuleConditions } from './spends-helpers';

export interface SpendRulesDrawerProps {
  open: boolean;
  onClose: () => void;
  onNavigateIntegrations: () => void;
  onRulesChanged: (message?: string) => void | Promise<void>;
}

export default function SpendRulesDrawer({
  open,
  onClose,
  onNavigateIntegrations,
  onRulesChanged,
}: SpendRulesDrawerProps) {
  const [tab, setTab] = useState<'custom' | 'actual'>('custom');
  const [data, setData] = useState<SpendRulesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(
    null,
  );

  // Add custom rule form
  const [matchText, setMatchText] = useState('');
  const [targetCategoryId, setTargetCategoryId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [recategorizing, setRecategorizing] = useState(false);
  const [syncingActual, setSyncingActual] = useState(false);

  const loadRules = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getSpendRules();
      setData(res);
      setTargetCategoryId(
        (prev) => prev || (res.categories[0] ? String(res.categories[0].id) : ''),
      );
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load rules.') });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    getSpendRules()
      .then((res) => {
        if (cancelled) return;
        setData(res);
        setBanner(null);
        setTargetCategoryId(
          (prev) => prev || (res.categories[0] ? String(res.categories[0].id) : ''),
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load rules.') });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleAddRule = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = matchText.trim();
    const catId = Number(targetCategoryId);
    if (cleaned.length < 2 || !Number.isInteger(catId) || catId <= 0) {
      setBanner({
        type: 'error',
        text: 'Enter at least 2 characters to match and select a target category.',
      });
      return;
    }
    setSubmitting(true);
    setBanner(null);
    try {
      const res = await createSpendRule({
        match_text: cleaned,
        target_category_id: catId,
        apply_now: true,
      });
      setMatchText('');
      await loadRules();
      const updatedCount = res.recategorized?.updated_count ?? 0;
      const msg = `Created custom rule "${cleaned}" and updated ${updatedCount} transaction(s).`;
      setBanner({ type: 'success', text: msg });
      await onRulesChanged(msg);
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to create custom rule.') });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteRule = async (ruleId: number) => {
    setDeletingId(ruleId);
    setBanner(null);
    try {
      await deleteSpendRule(ruleId);
      await loadRules();
      await onRulesChanged('Deleted custom categorization rule.');
      setBanner({ type: 'info', text: 'Custom rule deleted.' });
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to delete rule.') });
    } finally {
      setDeletingId(null);
    }
  };

  const handleRecategorize = async () => {
    setRecategorizing(true);
    setBanner(null);
    try {
      const res = await recategorizeSpends();
      const msg = `Re-evaluated ${res.evaluated_count} transaction(s): ${res.updated_count} updated, ${res.locked_skipped_count} manual locked preserved.`;
      setBanner({ type: 'success', text: msg });
      await onRulesChanged(msg);
    } catch (err: unknown) {
      setBanner({ type: 'error', text: getErrorMessage(err, 'Auto-categorization failed.') });
    } finally {
      setRecategorizing(false);
    }
  };

  const handleSyncActual = async () => {
    setSyncingActual(true);
    setBanner(null);
    try {
      const res = await syncActualBudgetRules();
      await loadRules();
      const msg = `Synced ${res.categories_synced} categories, ${res.rules_synced} rules, and ${res.payees_synced} payees from Actual Budget.`;
      setBanner({ type: 'success', text: msg });
      await onRulesChanged(msg);
    } catch (err: unknown) {
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to sync Actual Budget rules.'),
      });
    } finally {
      setSyncingActual(false);
    }
  };

  const actualConn = data?.actual_connection ?? null;
  const customRules = data?.custom_rules ?? [];
  const actualRules = data?.actual_rules ?? [];
  const categories = data?.categories ?? [];

  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      data-testid="spend-rules-drawer"
      slotProps={{
        paper: {
          sx: { width: { xs: '100%', sm: 520 }, maxWidth: '100vw', p: 2.5 },
        },
      }}
    >
      <Stack spacing={2} sx={{ height: '100%' }}>
        <Box
          sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
        >
          <Box>
            <Typography variant="h6">Categorization Rules</Typography>
            <Typography variant="caption" color="text.secondary">
              Precedence: Manual → Custom Rules → Actual Budget Rules → MCC → Keywords
            </Typography>
          </Box>
          <IconButton type="button" onClick={onClose} aria-label="Close rules drawer">
            <CloseIcon />
          </IconButton>
        </Box>

        {banner ? (
          <Alert severity={banner.type} onClose={() => setBanner(null)}>
            {banner.text}
          </Alert>
        ) : null}

        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Button
            type="button"
            variant="contained"
            size="small"
            startIcon={<AutoFixHighIcon />}
            disabled={recategorizing}
            data-testid="drawer-recategorize-btn"
            onClick={() => {
              void handleRecategorize();
            }}
          >
            {recategorizing ? 'Categorizing...' : 'Re-run Auto-Categorization'}
          </Button>
          {actualConn ? (
            <Button
              type="button"
              variant="outlined"
              size="small"
              startIcon={<SyncIcon />}
              disabled={syncingActual}
              onClick={() => {
                void handleSyncActual();
              }}
            >
              {syncingActual ? 'Syncing...' : 'Sync Actual Rules'}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outlined"
              size="small"
              startIcon={<SettingsOutlinedIcon />}
              onClick={() => {
                onClose();
                onNavigateIntegrations();
              }}
            >
              Connect Actual Budget
            </Button>
          )}
        </Stack>

        <Tabs
          value={tab}
          onChange={(_e, next: 'custom' | 'actual') => setTab(next)}
          sx={{ borderBottom: 1, borderColor: 'divider' }}
        >
          <Tab value="custom" label={`Custom Rules (${customRules.length})`} />
          <Tab value="actual" label={`Actual Budget (${actualRules.length})`} />
        </Tabs>

        <Box sx={{ flex: 1, overflowY: 'auto', pr: 0.5 }}>
          {loading && !data ? (
            <Typography variant="body2" color="text.secondary" sx={{ py: 3 }}>
              Loading rules...
            </Typography>
          ) : tab === 'custom' ? (
            <Stack spacing={2}>
              <Paper variant="outlined" sx={{ p: 2 }}>
                <Box component="form" onSubmit={handleAddRule}>
                  <Stack spacing={1.5}>
                    <Typography variant="subtitle2">Add Local Custom Rule</Typography>
                    <TextField
                      size="small"
                      label="Payee or Description Contains"
                      placeholder="e.g. Trader Joe's, Blue Bottle"
                      value={matchText}
                      onChange={(e) => setMatchText(e.target.value)}
                      disabled={submitting}
                      fullWidth
                    />
                    <FormControl size="small" fullWidth>
                      <InputLabel id="drawer-rule-cat-label">Target Category</InputLabel>
                      <Select<string>
                        labelId="drawer-rule-cat-label"
                        label="Target Category"
                        value={targetCategoryId}
                        onChange={(e) => setTargetCategoryId(e.target.value)}
                        disabled={submitting}
                      >
                        {categories.map((cat) => (
                          <MenuItem key={cat.id} value={String(cat.id)}>
                            {cat.group_name}: {cat.name}
                          </MenuItem>
                        ))}
                      </Select>
                    </FormControl>
                    <Button
                      type="submit"
                      variant="contained"
                      size="small"
                      startIcon={<AddIcon />}
                      disabled={submitting}
                    >
                      {submitting ? 'Adding...' : 'Add & Apply Rule'}
                    </Button>
                  </Stack>
                </Box>
              </Paper>

              {customRules.length === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  No local custom rules yet. Add one above or click &ldquo;Save Rule&rdquo; on any
                  transaction in the ledger.
                </Typography>
              ) : (
                <Stack spacing={1}>
                  {customRules.map((rule) => (
                    <Paper key={rule.id} variant="outlined" sx={{ p: 1.5 }}>
                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 1,
                        }}
                      >
                        <Stack spacing={0.5} sx={{ minWidth: 0 }}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {summarizeRuleConditions(rule)}
                          </Typography>
                          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                            <StatusChip
                              label={rule.target_category_name || 'No category'}
                              color="secondary"
                            />
                            <Typography variant="caption" color="text.secondary">
                              Priority {rule.priority}
                            </Typography>
                          </Stack>
                        </Stack>
                        <IconButton
                          type="button"
                          size="small"
                          color="error"
                          aria-label={`Delete custom rule ${rule.id}`}
                          disabled={deletingId === rule.id}
                          onClick={() => {
                            void handleDeleteRule(rule.id);
                          }}
                        >
                          <DeleteOutlinedIcon fontSize="small" />
                        </IconButton>
                      </Box>
                    </Paper>
                  ))}
                </Stack>
              )}
            </Stack>
          ) : (
            <Stack spacing={2}>
              {!actualConn ? (
                <Alert
                  severity="info"
                  action={
                    <Button
                      type="button"
                      size="small"
                      color="inherit"
                      onClick={() => {
                        onClose();
                        onNavigateIntegrations();
                      }}
                    >
                      Configure
                    </Button>
                  }
                >
                  Connect your self-hosted Actual Budget server in Settings → Connections to pull
                  categories, payees, and rules read-only.
                </Alert>
              ) : (
                <Paper variant="outlined" sx={{ p: 1.5 }}>
                  <Stack spacing={0.5}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <Typography variant="subtitle2">{actualConn.label}</Typography>
                      <StatusChip
                        label={actualConn.status}
                        color={actualConn.status === 'active' ? 'success' : 'error'}
                      />
                    </Stack>
                    <Typography variant="caption" color="text.secondary">
                      Last synced: {formatTimestamp(actualConn.last_synced_at)} ·{' '}
                      {actualConn.categories_synced_count} categories ·{' '}
                      {actualConn.rules_synced_count} rules · {actualConn.payees_synced_count}{' '}
                      payees
                    </Typography>
                    {actualConn.last_error ? (
                      <Alert severity="warning" variant="outlined" sx={{ mt: 1 }}>
                        {actualConn.last_error}
                      </Alert>
                    ) : null}
                  </Stack>
                </Paper>
              )}

              <Divider />

              {actualRules.length === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  No synced Actual Budget rules yet.
                </Typography>
              ) : (
                <Stack spacing={1}>
                  {actualRules.map((rule) => (
                    <Paper key={rule.id} variant="outlined" sx={{ p: 1.5 }}>
                      <Stack spacing={0.5}>
                        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                          <Chip size="small" variant="outlined" label={rule.stage.toUpperCase()} />
                          {rule.target_category_name ? (
                            <StatusChip label={rule.target_category_name} color="success" />
                          ) : (
                            <Chip size="small" variant="outlined" label="Payee / Note Rule" />
                          )}
                        </Stack>
                        <Typography variant="body2">{summarizeRuleConditions(rule)}</Typography>
                      </Stack>
                    </Paper>
                  ))}
                </Stack>
              )}
            </Stack>
          )}
        </Box>
      </Stack>
    </Drawer>
  );
}
