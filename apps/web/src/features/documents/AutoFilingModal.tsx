import CloseIcon from '@mui/icons-material/Close';
import RefreshIcon from '@mui/icons-material/Refresh';
import UndoIcon from '@mui/icons-material/Undo';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip, { type ChipProps } from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Tabs from '@mui/material/Tabs';
import Typography from '@mui/material/Typography';
import type {
  AutoFilingApplyResponse,
  AutoFilingPreviewItem,
  AutoFilingUndoResponse,
  MoveLogRecord,
  OwnerRole,
} from '@w2fu/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyAutoFiling,
  getAutoFilingHistory,
  getErrorMessage,
  type OwnerLabels,
  previewAutoFiling,
  undoAutoFiling,
} from '../../api/client';
import { KpiCard, ResponsiveTableBox, StatusChip } from '../../shared/components/UiPrimitives';
import { formatTimestamp } from '../../shared/formatters';

const OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const ACTION_BADGES: Record<string, { label: string; color: ChipProps['color'] }> = {
  move: { label: 'Move', color: 'success' },
  needs_review: { label: 'Needs Review', color: 'warning' },
  noop: { label: 'Already Filed', color: 'default' },
};

const MOVE_STATUS_BADGES: Record<string, { label: string; color: ChipProps['color'] }> = {
  moved: { label: 'Moved', color: 'success' },
  undone: { label: 'Undone', color: 'default' },
};

type AutoFilingTab = 'preview' | 'history';
type ActionFilter = 'all' | 'move' | 'needs_review' | 'noop';

type ExtendedApplyResponse = AutoFilingApplyResponse & {
  skipped?: number | unknown[];
};

type ExtendedMoveLogRecord = MoveLogRecord & {
  source_path?: string;
  destination_path?: string;
};

function formatOwnerLabel(
  owner: OwnerRole | string | null | undefined,
  ownerLabels: Record<string, string> = OWNER_LABELS,
): string {
  if (!owner) {
    return 'Unknown';
  }
  return ownerLabels[owner] || OWNER_LABELS[owner] || owner;
}

function isSelectableAction(action: AutoFilingPreviewItem['action']): boolean {
  return action === 'move' || action === 'needs_review';
}

export interface AutoFilingModalProps {
  isOpen: boolean;
  taxPath?: string;
  ownerLabels?: OwnerLabels;
  onClose: () => void;
  onCompleted?: (result: AutoFilingApplyResponse | AutoFilingUndoResponse) => void | Promise<void>;
}

export default function AutoFilingModal({
  isOpen,
  taxPath = '/Taxes',
  ownerLabels = OWNER_LABELS as unknown as OwnerLabels,
  onClose,
  onCompleted,
}: AutoFilingModalProps) {
  const [activeTab, setActiveTab] = useState<AutoFilingTab>('preview');
  const [actionFilter, setActionFilter] = useState<ActionFilter>('all');

  const [previews, setPreviews] = useState<AutoFilingPreviewItem[]>([]);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<ExtendedApplyResponse | null>(null);

  const [moves, setMoves] = useState<ExtendedMoveLogRecord[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [confirmUndoId, setConfirmUndoId] = useState<number | null>(null);
  const [undoingId, setUndoingId] = useState<number | null>(null);
  const [undoResult, setUndoResult] = useState('');
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);

  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    setConfirmApplyOpen(false);
    setConfirmUndoId(null);
    setApplyResult(null);
    setUndoResult('');
    if (isOpen) {
      setActiveTab('preview');
    }
  }

  const previewReqRef = useRef(0);
  const historyReqRef = useRef(0);
  const busy = applying || undoingId !== null;
  const ownerLabelsMap: Record<string, string> = { ...OWNER_LABELS, ...ownerLabels };

  const loadPreview = useCallback(async () => {
    const reqId = ++previewReqRef.current;
    setLoadingPreview(true);
    setPreviewError('');
    try {
      const data = await previewAutoFiling();
      if (reqId !== previewReqRef.current) {
        return;
      }
      const items = Array.isArray(data?.previews) ? data.previews : [];
      setPreviews(items);
      setSelectedIds(
        items.filter((item) => item.action === 'move').map((item) => String(item.document_id)),
      );
      setConfirmApplyOpen(false);
    } catch (err: unknown) {
      if (reqId !== previewReqRef.current) {
        return;
      }
      setPreviewError(getErrorMessage(err, 'Failed to preview auto-filing moves.'));
    } finally {
      if (reqId === previewReqRef.current) {
        setLoadingPreview(false);
      }
    }
  }, []);

  const loadHistory = useCallback(async () => {
    const reqId = ++historyReqRef.current;
    setLoadingHistory(true);
    setHistoryError('');
    try {
      const data = await getAutoFilingHistory();
      if (reqId !== historyReqRef.current) {
        return;
      }
      const items = Array.isArray(data?.moves) ? data.moves : [];
      setMoves(items);
    } catch (err: unknown) {
      if (reqId !== historyReqRef.current) {
        return;
      }
      setHistoryError(getErrorMessage(err, 'Failed to load auto-filing move history.'));
    } finally {
      if (reqId === historyReqRef.current) {
        setLoadingHistory(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      previewReqRef.current += 1;
      historyReqRef.current += 1;
      return;
    }
    void Promise.resolve().then(() => {
      void loadPreview();
      void loadHistory();
    });
  }, [isOpen, loadPreview, loadHistory]);

  const counts = useMemo(() => {
    let moveCount = 0;
    let reviewCount = 0;
    let noopCount = 0;
    for (const item of previews) {
      if (item.action === 'move') {
        moveCount += 1;
      } else if (item.action === 'needs_review') {
        reviewCount += 1;
      } else {
        noopCount += 1;
      }
    }
    return { moveCount, reviewCount, noopCount };
  }, [previews]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectableIds = useMemo(
    () =>
      previews
        .filter((item) => isSelectableAction(item.action))
        .map((item) => String(item.document_id)),
    [previews],
  );

  const filteredPreviews = useMemo(() => {
    if (actionFilter === 'all') {
      return previews;
    }
    return previews.filter((item) => item.action === actionFilter);
  }, [previews, actionFilter]);

  if (!isOpen) {
    return null;
  }

  function toggleDocumentSelection(docId: string) {
    const key = String(docId);
    setConfirmApplyOpen(false);
    setSelectedIds((prev) =>
      prev.includes(key) ? prev.filter((id) => id !== key) : [...prev, key],
    );
  }

  function selectAllMoveOnly() {
    setConfirmApplyOpen(false);
    setSelectedIds(
      previews.filter((item) => item.action === 'move').map((item) => String(item.document_id)),
    );
  }

  function selectAllActionable() {
    setConfirmApplyOpen(false);
    setSelectedIds(selectableIds);
  }

  function clearSelection() {
    setConfirmApplyOpen(false);
    setSelectedIds([]);
  }

  async function handleConfirmApply() {
    if (selectedIds.length === 0 || busy) {
      return;
    }
    setApplying(true);
    setPreviewError('');
    setApplyResult(null);
    try {
      const result = await applyAutoFiling(selectedIds);
      setApplyResult(result);
      setConfirmApplyOpen(false);
      await Promise.all([loadPreview(), loadHistory()]);
      if (typeof onCompleted === 'function') {
        await onCompleted(result);
      }
    } catch (err: unknown) {
      setPreviewError(getErrorMessage(err, 'Failed to apply WebDAV moves.'));
    } finally {
      setApplying(false);
    }
  }

  async function handleConfirmUndo(moveId: number) {
    if (busy) {
      return;
    }
    setUndoingId(moveId);
    setHistoryError('');
    setUndoResult('');
    try {
      const result = await undoAutoFiling(moveId);
      setConfirmUndoId(null);
      setUndoResult(
        result?.restored_path
          ? `Restored document to ${result.restored_path}`
          : `Move #${moveId} undone.`,
      );
      await Promise.all([loadHistory(), loadPreview()]);
      if (typeof onCompleted === 'function') {
        await onCompleted(result);
      }
    } catch (err: unknown) {
      setHistoryError(getErrorMessage(err, 'Failed to undo move.'));
    } finally {
      setUndoingId(null);
    }
  }

  const movedCount = Array.isArray(applyResult?.moved)
    ? applyResult.moved.length
    : (applyResult?.moved_count ?? 0);
  const skippedCount =
    typeof applyResult?.skipped === 'number'
      ? applyResult.skipped
      : Array.isArray(applyResult?.skipped)
        ? applyResult.skipped.length
        : (applyResult?.skipped_count ?? 0);
  const applyErrors = Array.isArray(applyResult?.errors) ? applyResult.errors : [];

  const filterButtons: { id: ActionFilter; label: string }[] = [
    { id: 'all', label: `All (${previews.length})` },
    { id: 'move', label: `Move Ready (${counts.moveCount})` },
    { id: 'needs_review', label: `Needs Review (${counts.reviewCount})` },
    { id: 'noop', label: `Already Filed (${counts.noopCount})` },
  ];

  return (
    <Dialog
      open={isOpen}
      onClose={() => {
        if (!busy) {
          onClose();
        }
      }}
      maxWidth="lg"
      fullWidth
      aria-labelledby="autofiling-modal-title"
    >
      <DialogTitle sx={{ pb: 1 }}>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 2,
          }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography
              id="autofiling-modal-title"
              variant="h6"
              component="span"
              sx={{ display: 'block' }}
            >
              Nextcloud Auto-Filing
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
              Organize PDFs inside {taxPath} via non-destructive WebDAV MOVE with full undo log.
            </Typography>
          </Box>
          <IconButton
            size="small"
            onClick={onClose}
            disabled={busy}
            aria-label="Close auto-filing dialog"
          >
            <CloseIcon />
          </IconButton>
        </Box>
      </DialogTitle>

      <DialogContent dividers>
        <Stack spacing={2.5}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 1.5,
              borderBottom: 1,
              borderColor: 'divider',
            }}
          >
            <Tabs
              value={activeTab}
              onChange={(_event, nextTab: AutoFilingTab) => {
                setActiveTab(nextTab);
                if (nextTab === 'history') {
                  loadHistory();
                }
              }}
              aria-label="Auto-filing sections"
            >
              <Tab value="preview" label="Preview Moves" disabled={busy} />
              <Tab value="history" label="Move History" disabled={busy} />
            </Tabs>

            <Box sx={{ pb: 0.75 }}>
              {activeTab === 'preview' ? (
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<RefreshIcon />}
                  onClick={loadPreview}
                  disabled={loadingPreview || busy}
                >
                  {loadingPreview ? 'Refreshing...' : 'Refresh Preview'}
                </Button>
              ) : (
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<RefreshIcon />}
                  onClick={loadHistory}
                  disabled={loadingHistory || busy}
                >
                  {loadingHistory ? 'Refreshing...' : 'Refresh History'}
                </Button>
              )}
            </Box>
          </Box>

          {activeTab === 'preview' ? (
            <Stack spacing={2} role="tabpanel" aria-label="Preview Moves">
              {previewError ? (
                <Alert severity="error" role="alert">
                  {previewError}
                </Alert>
              ) : null}

              {applyResult ? (
                <Alert severity={applyErrors.length > 0 ? 'warning' : 'success'} role="status">
                  <Typography variant="body2">
                    <strong>Auto-filing complete:</strong> {movedCount} moved, {skippedCount}{' '}
                    skipped, {applyErrors.length} error(s).
                  </Typography>
                  {applyErrors.length > 0 ? (
                    <Box component="ul" sx={{ mt: 1, mb: 0, pl: 2.5 }}>
                      {applyErrors.map((errItem, idx) => (
                        <li key={errItem.document_id || idx}>
                          <Typography variant="caption" component="span" className="mono-value">
                            {errItem.from_path || errItem.document_id}
                          </Typography>
                          : {errItem.error}
                        </li>
                      ))}
                    </Box>
                  ) : null}
                </Alert>
              ) : null}

              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: { xs: 'repeat(2, 1fr)', md: 'repeat(4, 1fr)' },
                  gap: 1.5,
                }}
              >
                <KpiCard label="Move" value={String(counts.moveCount)} valueColor="success" />
                <KpiCard
                  label="Needs Review"
                  value={String(counts.reviewCount)}
                  valueColor="warning"
                />
                <KpiCard label="Already Filed / No-op" value={String(counts.noopCount)} />
                <KpiCard
                  label="Selected"
                  value={String(selectedIds.length)}
                  valueColor="primary"
                  highlight
                />
              </Box>

              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 1.5,
                }}
              >
                <Stack
                  direction="row"
                  spacing={0.75}
                  useFlexGap
                  role="group"
                  aria-label="Filter auto-filing actions"
                  sx={{ flexWrap: 'wrap' }}
                >
                  {filterButtons.map((f) => (
                    <Chip
                      key={f.id}
                      label={f.label}
                      clickable
                      color={actionFilter === f.id ? 'primary' : 'default'}
                      variant={actionFilter === f.id ? 'filled' : 'outlined'}
                      onClick={() => setActionFilter(f.id)}
                      sx={{ fontWeight: 600 }}
                    />
                  ))}
                </Stack>

                <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={selectAllMoveOnly}
                    disabled={busy || counts.moveCount === 0}
                  >
                    Select Move Ready ({counts.moveCount})
                  </Button>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={selectAllActionable}
                    disabled={busy || selectableIds.length === 0}
                  >
                    Select All Actionable ({selectableIds.length})
                  </Button>
                  <Button
                    size="small"
                    variant="text"
                    onClick={clearSelection}
                    disabled={busy || selectedIds.length === 0}
                  >
                    Clear Selection
                  </Button>
                </Stack>
              </Box>

              {loadingPreview && previews.length === 0 ? (
                <Box sx={{ p: 4, textAlign: 'center' }}>
                  <Typography variant="subtitle1">Calculating Nextcloud move preview...</Typography>
                </Box>
              ) : filteredPreviews.length === 0 ? (
                <Box sx={{ p: 4, textAlign: 'center' }}>
                  <Typography variant="subtitle1" sx={{ mb: 0.5 }}>
                    {previews.length === 0
                      ? 'No Nextcloud documents to evaluate'
                      : 'No documents match this action filter'}
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    {previews.length === 0
                      ? 'Sync Nextcloud documents first to preview auto-filing paths.'
                      : 'Switch filter pills above to inspect other documents.'}
                  </Typography>
                </Box>
              ) : (
                <ResponsiveTableBox>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell padding="checkbox">Select</TableCell>
                        <TableCell>File</TableCell>
                        <TableCell>Detected Metadata</TableCell>
                        <TableCell>Current Path &rarr; Target Path</TableCell>
                        <TableCell>Action</TableCell>
                        <TableCell>Reason</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {filteredPreviews.map((item) => {
                        const docId = String(item.document_id);
                        const selectable = isSelectableAction(item.action);
                        const badge = ACTION_BADGES[item.action] || {
                          label: item.action || 'unknown',
                          color: 'default' as ChipProps['color'],
                        };
                        const destination = item.target_path || item.target_relative_path || '—';

                        return (
                          <TableRow
                            key={docId}
                            hover
                            sx={item.action === 'noop' ? { opacity: 0.6 } : undefined}
                          >
                            <TableCell padding="checkbox">
                              <Checkbox
                                size="small"
                                checked={selectedSet.has(docId)}
                                onChange={() => toggleDocumentSelection(docId)}
                                disabled={!selectable || busy}
                                slotProps={{
                                  input: {
                                    'aria-label': `Select ${item.original_filename || docId}`,
                                  },
                                }}
                              />
                            </TableCell>
                            <TableCell>
                              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                {item.original_filename || docId}
                              </Typography>
                            </TableCell>
                            <TableCell>
                              <Typography variant="caption" sx={{ display: 'block' }}>
                                Owner: {formatOwnerLabel(item.doc_owner, ownerLabelsMap)}
                              </Typography>
                              <Typography variant="caption" sx={{ display: 'block' }}>
                                Year: {item.tax_year ?? 'Unassigned'}
                              </Typography>
                              <Typography variant="caption" sx={{ display: 'block' }}>
                                Category: {item.doc_category || 'Unclassified'}
                              </Typography>
                            </TableCell>
                            <TableCell>
                              <Typography
                                variant="caption"
                                className="mono-value"
                                color="error.main"
                                sx={{ display: 'block', wordBreak: 'break-all' }}
                              >
                                &minus; {item.current_path || '—'}
                              </Typography>
                              <Typography
                                variant="caption"
                                className="mono-value"
                                color="success.main"
                                sx={{ display: 'block', wordBreak: 'break-all' }}
                              >
                                + {destination}
                              </Typography>
                            </TableCell>
                            <TableCell>
                              <StatusChip label={badge.label} color={badge.color} />
                            </TableCell>
                            <TableCell>
                              <Typography variant="body2">{item.reason || '—'}</Typography>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </ResponsiveTableBox>
              )}

              {confirmApplyOpen ? (
                <Alert
                  severity="warning"
                  role="alertdialog"
                  aria-label="Confirm WebDAV moves"
                  action={
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <Button
                        size="small"
                        variant="outlined"
                        color="inherit"
                        onClick={() => setConfirmApplyOpen(false)}
                        disabled={applying}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="small"
                        variant="contained"
                        onClick={handleConfirmApply}
                        disabled={applying}
                      >
                        {applying ? 'Moving...' : 'Confirm Move'}
                      </Button>
                    </Stack>
                  }
                >
                  Confirm WebDAV MOVE inside {taxPath} for {selectedIds.length} document(s)? No
                  files will be deleted.
                </Alert>
              ) : null}
            </Stack>
          ) : (
            <Stack spacing={2} role="tabpanel" aria-label="Move History">
              {historyError ? (
                <Alert severity="error" role="alert">
                  {historyError}
                </Alert>
              ) : null}

              {undoResult ? (
                <Alert severity="success" role="status">
                  {undoResult}
                </Alert>
              ) : null}

              {loadingHistory && moves.length === 0 ? (
                <Box sx={{ p: 4, textAlign: 'center' }}>
                  <Typography variant="subtitle1">Loading move history...</Typography>
                </Box>
              ) : moves.length === 0 ? (
                <Box sx={{ p: 4, textAlign: 'center' }}>
                  <Typography variant="subtitle1" sx={{ mb: 0.5 }}>
                    No auto-filing moves logged yet
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    Applied WebDAV moves will appear here with one-click undo support.
                  </Typography>
                </Box>
              ) : (
                <ResponsiveTableBox>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Date</TableCell>
                        <TableCell>File</TableCell>
                        <TableCell>Source &rarr; Destination</TableCell>
                        <TableCell>Status</TableCell>
                        <TableCell align="right">Action</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {moves.map((move) => {
                        const sourcePath = move.source_path || move.from_path || '—';
                        const destPath = move.destination_path || move.to_path || '—';
                        const statusBadge = MOVE_STATUS_BADGES[move.status] || {
                          label: move.status || 'unknown',
                          color: 'default' as ChipProps['color'],
                        };
                        const canUndo = move.status === 'moved';
                        const isConfirmingThis = confirmUndoId === move.id;
                        const isUndoingThis = undoingId === move.id;

                        return (
                          <TableRow key={move.id} hover>
                            <TableCell>
                              <Typography variant="body2">
                                {formatTimestamp(move.created_at)}
                              </Typography>
                              {move.initiated_by ? (
                                <Typography variant="caption" color="text.secondary">
                                  by {move.initiated_by}
                                </Typography>
                              ) : null}
                            </TableCell>
                            <TableCell>
                              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                {move.original_filename || move.document_id}
                              </Typography>
                              {move.reason ? (
                                <Typography variant="caption" color="text.secondary">
                                  {move.reason}
                                </Typography>
                              ) : null}
                            </TableCell>
                            <TableCell>
                              <Typography
                                variant="caption"
                                className="mono-value"
                                sx={{ display: 'block', wordBreak: 'break-all' }}
                              >
                                {sourcePath}
                              </Typography>
                              <Typography
                                variant="caption"
                                className="mono-value"
                                color="primary.main"
                                sx={{ display: 'block', wordBreak: 'break-all' }}
                              >
                                &rarr; {destPath}
                              </Typography>
                            </TableCell>
                            <TableCell>
                              <StatusChip label={statusBadge.label} color={statusBadge.color} />
                            </TableCell>
                            <TableCell align="right">
                              {canUndo ? (
                                isConfirmingThis ? (
                                  <Stack
                                    direction="row"
                                    spacing={1}
                                    sx={{ justifyContent: 'flex-end' }}
                                  >
                                    <Button
                                      size="small"
                                      variant="contained"
                                      onClick={() => handleConfirmUndo(move.id)}
                                      disabled={busy}
                                    >
                                      {isUndoingThis ? 'Undoing...' : 'Confirm Undo'}
                                    </Button>
                                    <Button
                                      size="small"
                                      variant="outlined"
                                      onClick={() => setConfirmUndoId(null)}
                                      disabled={busy}
                                    >
                                      Cancel
                                    </Button>
                                  </Stack>
                                ) : (
                                  <Button
                                    size="small"
                                    variant="outlined"
                                    startIcon={<UndoIcon />}
                                    onClick={() => setConfirmUndoId(move.id)}
                                    disabled={busy}
                                  >
                                    Undo
                                  </Button>
                                )
                              ) : (
                                <Typography variant="caption" color="text.secondary">
                                  {move.undone_at
                                    ? `Undone ${formatTimestamp(move.undone_at)}`
                                    : 'Undone'}
                                </Typography>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </ResponsiveTableBox>
              )}
            </Stack>
          )}
        </Stack>
      </DialogContent>

      <DialogActions sx={{ px: 3, py: 2 }}>
        <Button variant="outlined" onClick={onClose} disabled={busy}>
          Close
        </Button>
        {activeTab === 'preview' ? (
          <Button
            variant="contained"
            onClick={() => setConfirmApplyOpen(true)}
            disabled={busy || loadingPreview || selectedIds.length === 0 || confirmApplyOpen}
          >
            Apply Moves ({selectedIds.length})
          </Button>
        ) : null}
      </DialogActions>
    </Dialog>
  );
}
