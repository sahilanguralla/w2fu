import AddIcon from '@mui/icons-material/Add';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import RestoreIcon from '@mui/icons-material/Restore';
import SearchIcon from '@mui/icons-material/Search';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CardHeader from '@mui/material/CardHeader';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import FormControl from '@mui/material/FormControl';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type { SpendCategoryRecord, SpendTransactionItem } from '@w2fu/shared';
import React, { useState } from 'react';
import { getErrorMessage, updateSpendTransactionCategory } from '../../api/client';
import { ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import { formatCurrency } from '../../shared/formatters';
import { getMatchSourceBadge, suggestMatchTextFromTransaction } from './spends-helpers';

export interface SpendsLedgerCardProps {
  transactions: readonly SpendTransactionItem[];
  totalCount: number;
  categories: readonly SpendCategoryRecord[];
  selectedCategoryId: number | 'uncategorized' | null;
  searchQuery: string;
  page: number;
  rowsPerPage: number;
  loading: boolean;
  onSelectCategory: (categoryId: number | 'uncategorized' | null) => void;
  onSearchChange: (q: string) => void;
  onPageChange: (nextPage: number) => void;
  onRowsPerPageChange: (nextRowsPerPage: number) => void;
  onMutated: (message?: string) => void | Promise<void>;
}

export default function SpendsLedgerCard({
  transactions,
  totalCount,
  categories,
  selectedCategoryId,
  searchQuery,
  page,
  rowsPerPage,
  loading,
  onSelectCategory,
  onSearchChange,
  onPageChange,
  onRowsPerPageChange,
  onMutated,
}: SpendsLedgerCardProps) {
  const [busyTxId, setBusyTxId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Quick "+ Save Rule" dialog state
  const [ruleTargetTx, setRuleTargetTx] = useState<SpendTransactionItem | null>(null);
  const [ruleMatchText, setRuleMatchText] = useState('');
  const [ruleCategoryId, setRuleCategoryId] = useState<number | ''>('');
  const [savingRule, setSavingRule] = useState(false);

  const isUncategorizedOnly = selectedCategoryId === 'uncategorized';

  const handleCategoryChange = async (tx: SpendTransactionItem, rawVal: string) => {
    const nextCatId = rawVal === '' ? null : Number(rawVal);
    setBusyTxId(tx.id);
    setErrorMsg(null);
    try {
      await updateSpendTransactionCategory(tx.id, { category_id: nextCatId });
      await onMutated();
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, 'Failed to update transaction category.'));
    } finally {
      setBusyTxId(null);
    }
  };

  const handleResetToAuto = async (tx: SpendTransactionItem) => {
    setBusyTxId(tx.id);
    setErrorMsg(null);
    try {
      await updateSpendTransactionCategory(tx.id, { reset_to_auto: true });
      await onMutated('Unlocked transaction and re-applied automatic categorization.');
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, 'Failed to reset transaction category.'));
    } finally {
      setBusyTxId(null);
    }
  };

  const openSaveRuleDialog = (tx: SpendTransactionItem) => {
    setRuleTargetTx(tx);
    setRuleMatchText(
      suggestMatchTextFromTransaction(tx.normalized_payee || tx.payee, tx.description),
    );
    setRuleCategoryId(tx.spend_category_id ?? categories[0]?.id ?? '');
    setErrorMsg(null);
  };

  const handleSaveRuleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!ruleTargetTx || typeof ruleCategoryId !== 'number') return;
    const cleaned = ruleMatchText.trim();
    if (cleaned.length < 2) {
      setErrorMsg('Rule match text must be at least 2 characters.');
      return;
    }
    setSavingRule(true);
    setErrorMsg(null);
    try {
      const res = await updateSpendTransactionCategory(ruleTargetTx.id, {
        category_id: ruleCategoryId,
        create_rule: { match_text: cleaned },
      });
      setRuleTargetTx(null);
      await onMutated(
        `Saved custom rule for "${cleaned}" and updated ${res.rule_applied_count} unlocked transaction(s).`,
      );
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, 'Failed to save categorization rule.'));
    } finally {
      setSavingRule(false);
    }
  };

  return (
    <Card data-testid="spends-ledger-card">
      <CardHeader
        title="Categorized Spending Ledger"
        subheader="Assign categories inline or save a reusable rule for recurring merchants"
        sx={{ pb: 1 }}
      />
      <Divider />
      <CardContent>
        <Stack spacing={2}>
          {errorMsg ? (
            <Alert severity="error" onClose={() => setErrorMsg(null)} role="alert">
              {errorMsg}
            </Alert>
          ) : null}

          <Stack
            direction={{ xs: 'column', md: 'row' }}
            spacing={1.5}
            sx={{ alignItems: { md: 'center' }, justifyContent: 'space-between' }}
          >
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1.5}
              sx={{ flex: 1, alignItems: { sm: 'center' } }}
            >
              <TextField
                size="small"
                placeholder="Search merchant, description, MCC, or account..."
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                data-testid="spends-search-input"
                sx={{ minWidth: { xs: '100%', sm: 260 }, flex: 1 }}
                slotProps={{
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <SearchIcon fontSize="small" />
                      </InputAdornment>
                    ),
                  },
                }}
              />

              <FormControl size="small" sx={{ minWidth: 200 }}>
                <InputLabel id="spends-category-filter-label">Category</InputLabel>
                <Select<string>
                  labelId="spends-category-filter-label"
                  id="spends-category-filter"
                  label="Category"
                  value={
                    selectedCategoryId === null
                      ? 'all'
                      : selectedCategoryId === 'uncategorized'
                        ? 'uncategorized'
                        : String(selectedCategoryId)
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === 'all') onSelectCategory(null);
                    else if (v === 'uncategorized') onSelectCategory('uncategorized');
                    else onSelectCategory(Number(v));
                  }}
                >
                  <MenuItem value="all">All Categories</MenuItem>
                  <MenuItem value="uncategorized">Uncategorized Only</MenuItem>
                  {categories.map((cat) => (
                    <MenuItem key={cat.id} value={String(cat.id)}>
                      {cat.group_name}: {cat.name}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Stack>

            <FormControlLabel
              control={
                <Switch
                  size="small"
                  checked={isUncategorizedOnly}
                  onChange={(e) => onSelectCategory(e.target.checked ? 'uncategorized' : null)}
                  data-testid="spends-uncategorized-toggle"
                />
              }
              label={<Typography variant="body2">Uncategorized Only</Typography>}
              sx={{ mr: 0 }}
            />
          </Stack>

          <ResponsiveTableBox>
            <Table size="small" aria-label="Categorized spending transactions">
              <TableHead>
                <TableRow>
                  <TableCell>Date</TableCell>
                  <TableCell>Merchant / Description</TableCell>
                  <TableCell>Account</TableCell>
                  <TableCell>Category</TableCell>
                  <TableCell>Matched By</TableCell>
                  <TableCell align="right">Amount</TableCell>
                  <TableCell align="right">Rule</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {transactions.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} align="center" sx={{ py: 4 }}>
                      <Typography variant="body2" color="text.secondary">
                        {loading
                          ? 'Loading spending transactions...'
                          : 'No matching spending transactions found.'}
                      </Typography>
                    </TableCell>
                  </TableRow>
                ) : (
                  transactions.map((tx) => {
                    const badge = getMatchSourceBadge(tx.spend_category_source, tx.mcc_code);
                    const isBusy = busyTxId === tx.id;
                    const primaryLabel =
                      tx.normalized_payee || tx.payee || tx.description || 'Unknown';
                    const secondaryLabel =
                      tx.description && tx.description !== primaryLabel ? tx.description : '';

                    return (
                      <TableRow key={tx.id} hover data-testid={`spend-tx-row-${tx.id}`}>
                        <TableCell sx={{ whiteSpace: 'nowrap' }} className="mono-value">
                          {tx.posted_date}
                        </TableCell>
                        <TableCell sx={{ maxWidth: 280 }}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }} noWrap>
                            {primaryLabel}
                          </Typography>
                          {secondaryLabel ? (
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              noWrap
                              sx={{ display: 'block' }}
                            >
                              {secondaryLabel}
                            </Typography>
                          ) : null}
                        </TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>
                          <Typography variant="caption" color="text.secondary">
                            {tx.account_label}
                          </Typography>
                        </TableCell>
                        <TableCell sx={{ minWidth: 190 }}>
                          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                            <Select<string>
                              size="small"
                              value={
                                tx.spend_category_id !== null ? String(tx.spend_category_id) : ''
                              }
                              displayEmpty
                              disabled={isBusy}
                              inputProps={{ 'aria-label': `Category for ${primaryLabel}` }}
                              onChange={(e) => {
                                void handleCategoryChange(tx, e.target.value);
                              }}
                              sx={{ minWidth: 165, fontSize: '0.8125rem' }}
                            >
                              <MenuItem value="">
                                <em>Uncategorized</em>
                              </MenuItem>
                              {categories.map((cat) => (
                                <MenuItem key={cat.id} value={String(cat.id)}>
                                  {cat.name}
                                </MenuItem>
                              ))}
                            </Select>
                            {tx.spend_category_locked ? (
                              <Tooltip title="Manual override locked. Click to unlock and reset to automatic rules.">
                                <IconButton
                                  type="button"
                                  size="small"
                                  aria-label="Unlock and reset to automatic categorization"
                                  disabled={isBusy}
                                  onClick={() => {
                                    void handleResetToAuto(tx);
                                  }}
                                >
                                  <RestoreIcon fontSize="small" />
                                </IconButton>
                              </Tooltip>
                            ) : null}
                          </Stack>
                        </TableCell>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>
                          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                            <StatusChip label={badge.label} color={badge.color} />
                            {tx.spend_category_locked ? (
                              <Tooltip title="Locked against automatic re-categorization">
                                <LockOutlinedIcon fontSize="inherit" color="action" />
                              </Tooltip>
                            ) : null}
                          </Stack>
                        </TableCell>
                        <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                          <Typography
                            variant="body2"
                            className="mono-value"
                            sx={{ fontWeight: 600 }}
                          >
                            {formatCurrency(tx.effective_amount_cents)}
                          </Typography>
                        </TableCell>
                        <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                          <Tooltip title="Save a custom rule from this transaction">
                            <Button
                              type="button"
                              size="small"
                              variant="text"
                              startIcon={<AddIcon fontSize="small" />}
                              onClick={() => openSaveRuleDialog(tx)}
                              data-testid={`spend-save-rule-btn-${tx.id}`}
                            >
                              Save Rule
                            </Button>
                          </Tooltip>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </ResponsiveTableBox>

          <TablePagination
            component="div"
            count={totalCount}
            page={page}
            rowsPerPage={rowsPerPage}
            rowsPerPageOptions={[25, 50, 100]}
            onPageChange={(_e, nextPage) => onPageChange(nextPage)}
            onRowsPerPageChange={(e) => onRowsPerPageChange(Number(e.target.value))}
          />
        </Stack>
      </CardContent>

      {/* Quick Save Rule Dialog */}
      <Dialog
        open={Boolean(ruleTargetTx)}
        onClose={() => {
          if (!savingRule) setRuleTargetTx(null);
        }}
        maxWidth="xs"
        fullWidth
        aria-labelledby="save-spend-rule-dialog-title"
      >
        <Box component="form" onSubmit={handleSaveRuleSubmit}>
          <DialogTitle id="save-spend-rule-dialog-title">Save Categorization Rule</DialogTitle>
          <DialogContent dividers>
            <Stack spacing={2} sx={{ pt: 0.5 }}>
              <Typography variant="body2" color="text.secondary">
                Create a local w2fu rule so matching unlocked transactions are categorized
                automatically (takes precedence over Actual Budget rules, MCC, and keywords).
              </Typography>
              <TextField
                label="When Payee or Description Contains"
                value={ruleMatchText}
                onChange={(e) => setRuleMatchText(e.target.value)}
                size="small"
                fullWidth
                required
                disabled={savingRule}
              />
              <FormControl size="small" fullWidth required>
                <InputLabel id="quick-rule-category-label">Assign Category</InputLabel>
                <Select<string>
                  labelId="quick-rule-category-label"
                  label="Assign Category"
                  value={ruleCategoryId === '' ? '' : String(ruleCategoryId)}
                  onChange={(e) => setRuleCategoryId(Number(e.target.value))}
                  disabled={savingRule}
                >
                  {categories.map((cat) => (
                    <MenuItem key={cat.id} value={String(cat.id)}>
                      {cat.group_name}: {cat.name}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
              {ruleTargetTx ? (
                <Chip
                  size="small"
                  variant="outlined"
                  label={`Example: ${ruleTargetTx.payee || ruleTargetTx.description}`}
                />
              ) : null}
            </Stack>
          </DialogContent>
          <DialogActions sx={{ px: 2.5, py: 1.5 }}>
            <Button
              type="button"
              variant="outlined"
              disabled={savingRule}
              onClick={() => setRuleTargetTx(null)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="contained" disabled={savingRule}>
              {savingRule ? 'Saving...' : 'Save & Apply Rule'}
            </Button>
          </DialogActions>
        </Box>
      </Dialog>
    </Card>
  );
}
