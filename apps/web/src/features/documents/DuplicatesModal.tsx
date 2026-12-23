import ArchiveOutlinedIcon from '@mui/icons-material/ArchiveOutlined';
import CloseIcon from '@mui/icons-material/Close';
import DeleteOutlinedIcon from '@mui/icons-material/DeleteOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import Chip, { type ChipProps } from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import type {
  DuplicateDocumentSummary,
  DuplicateGroup,
  DuplicateMatchType,
  DuplicateResolveAction,
  ResolveDuplicatesResponse,
} from '@w2fu/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getErrorMessage,
  isUnauthorizedError,
  listDocumentDuplicates,
  type OwnerLabels,
  resolveDocumentDuplicates,
} from '../../api/client';
import { KpiCard, StatusChip } from '../../shared/components/UiPrimitives';
import { formatBytes } from '../../shared/formatters';

const DEFAULT_OWNER_LABELS: Record<string, string> = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

const MATCH_TYPE_META: Record<DuplicateMatchType, { label: string; color: ChipProps['color'] }> = {
  semantic_record: {
    label: 'Semantic Record',
    color: 'info',
  },
  normalized_text: {
    label: 'Normalized Text',
    color: 'warning',
  },
  exact_sha256: {
    label: 'Exact SHA-256',
    color: 'primary',
  },
};

function getMatchTypeMeta(matchType: DuplicateMatchType | string): {
  label: string;
  color: ChipProps['color'];
} {
  if (matchType in MATCH_TYPE_META) {
    return MATCH_TYPE_META[matchType as DuplicateMatchType];
  }
  return { label: String(matchType || 'Duplicate'), color: 'default' };
}

function formatShortHash(sha256: string | null | undefined): string {
  if (!sha256) {
    return '—';
  }
  return sha256.slice(0, 12);
}

function formatSourceLabel(source: string | null | undefined): string {
  if (source === 'nextcloud') {
    return 'Nextcloud';
  }
  if (source === 'ui_upload') {
    return 'UI Upload';
  }
  return source || 'Unknown';
}

export interface DuplicatesModalProps {
  isOpen: boolean;
  taxYear?: number | null;
  ownerLabels?: OwnerLabels;
  onClose: () => void;
  onResolved?: (result: ResolveDuplicatesResponse) => void | Promise<void>;
  onUnauthorized?: () => void;
}

export default function DuplicatesModal({
  isOpen,
  taxYear = null,
  ownerLabels,
  onClose,
  onResolved,
  onUnauthorized,
}: DuplicatesModalProps) {
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [totalGroups, setTotalGroups] = useState(0);
  const [totalDuplicateDocs, setTotalDuplicateDocs] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [selectedByGroup, setSelectedByGroup] = useState<Record<string, string[]>>({});
  const [confirmRemoveGroupId, setConfirmRemoveGroupId] = useState<string | null>(null);
  const [resolvingGroupId, setResolvingGroupId] = useState<string | null>(null);
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen);

  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen);
    if (isOpen) {
      setStatusMessage('');
    }
  }

  const reqIdRef = useRef(0);
  const busy = resolvingGroupId !== null;
  const ownerLabelsMap: Record<string, string> = {
    ...DEFAULT_OWNER_LABELS,
    ...(ownerLabels || {}),
  };

  const loadDuplicates = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await listDocumentDuplicates(taxYear);
      if (reqId !== reqIdRef.current) {
        return;
      }
      const nextGroups = Array.isArray(res?.groups) ? res.groups : [];
      setGroups(nextGroups);
      setTotalGroups(typeof res?.total_groups === 'number' ? res.total_groups : nextGroups.length);
      setTotalDuplicateDocs(
        typeof res?.total_duplicate_documents === 'number'
          ? res.total_duplicate_documents
          : nextGroups.reduce(
              (sum, g) => sum + (Array.isArray(g.duplicates) ? g.duplicates.length : 0),
              0,
            ),
      );
      const initialSelections: Record<string, string[]> = {};
      for (const group of nextGroups) {
        initialSelections[group.group_id] = Array.isArray(group.duplicates)
          ? group.duplicates.map((d) => d.id)
          : [];
      }
      setSelectedByGroup(initialSelections);
      setConfirmRemoveGroupId(null);
    } catch (err: unknown) {
      if (reqId !== reqIdRef.current) {
        return;
      }
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to scan for duplicate documents.'));
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [onUnauthorized, taxYear]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    void Promise.resolve().then(() => {
      void loadDuplicates();
    });
  }, [isOpen, loadDuplicates]);

  if (!isOpen) {
    return null;
  }

  function toggleCandidate(groupId: string, docId: string) {
    setSelectedByGroup((prev) => {
      const existing = prev[groupId] || [];
      const next = existing.includes(docId)
        ? existing.filter((id) => id !== docId)
        : [...existing, docId];
      return { ...prev, [groupId]: next };
    });
    if (confirmRemoveGroupId === groupId) {
      setConfirmRemoveGroupId(null);
    }
  }

  async function handleResolveGroup(group: DuplicateGroup, action: DuplicateResolveAction) {
    const selectedIds = selectedByGroup[group.group_id] || [];
    if (selectedIds.length === 0) {
      setError('Select at least one duplicate document to resolve.');
      return;
    }

    setResolvingGroupId(group.group_id);
    setError('');
    setStatusMessage('');
    try {
      const result = await resolveDocumentDuplicates({
        canonical_document_id: group.canonical.id,
        duplicate_document_ids: selectedIds,
        action,
        reason:
          action === 'archive'
            ? `Archived duplicate via Review Duplicates (${group.match_type})`
            : `Removed duplicate DB record via Review Duplicates (${group.match_type})`,
      });
      const processedCount = Array.isArray(result?.processed_document_ids)
        ? result.processed_document_ids.length
        : selectedIds.length;
      const preservedCount = result?.preserved_overrides_count ?? 0;
      const actionVerb = action === 'archive' ? 'Archived' : 'Removed from DB';
      const migrationSuffix =
        preservedCount > 0
          ? ` Migrated ${preservedCount} user override(s) to "${group.canonical.original_filename}".`
          : '';
      setStatusMessage(`${actionVerb} ${processedCount} duplicate document(s).${migrationSuffix}`);
      setConfirmRemoveGroupId(null);
      await loadDuplicates();
      if (onResolved) {
        await onResolved(result);
      }
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        onUnauthorized?.();
        return;
      }
      setError(getErrorMessage(err, 'Failed to resolve duplicate documents.'));
    } finally {
      setResolvingGroupId(null);
    }
  }

  function renderMetaSummary(doc: DuplicateDocumentSummary) {
    const ownerLabel = doc.doc_owner ? ownerLabelsMap[doc.doc_owner] || doc.doc_owner : null;
    return (
      <Stack
        direction="row"
        spacing={0.75}
        useFlexGap
        sx={{ mt: 1, alignItems: 'center', flexWrap: 'wrap' }}
      >
        <StatusChip
          label={
            doc.tax_year !== null && doc.tax_year !== undefined ? String(doc.tax_year) : 'No year'
          }
          color="primary"
        />
        {doc.doc_category ? <StatusChip label={doc.doc_category} /> : null}
        {ownerLabel ? <StatusChip label={ownerLabel} color="info" /> : null}
        {doc.institution ? <StatusChip label={doc.institution} /> : null}
        <StatusChip label={formatSourceLabel(doc.source)} />
        <Typography
          variant="caption"
          color="text.secondary"
          className="mono-value"
          title={doc.sha256}
        >
          SHA {formatShortHash(doc.sha256)}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {formatBytes(doc.size_bytes)} · {doc.line_items_count} line item
          {doc.line_items_count === 1 ? '' : 's'}
        </Typography>
      </Stack>
    );
  }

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
      aria-labelledby="duplicates-modal-title"
    >
      <DialogTitle id="duplicates-modal-title-bar" sx={{ pb: 1.5 }}>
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
              id="duplicates-modal-title"
              variant="h6"
              component="span"
              sx={{ display: 'block' }}
            >
              Review Duplicate Documents
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
              Inspect exact, normalized-text, and semantic duplicate PDFs. User overrides and audit
              history are preserved on the canonical document; Nextcloud files are never deleted.
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexShrink: 0 }}>
            <Button
              size="small"
              variant="outlined"
              startIcon={<RefreshIcon />}
              onClick={loadDuplicates}
              disabled={loading || busy}
            >
              {loading ? 'Scanning...' : 'Rescan'}
            </Button>
            <IconButton
              size="small"
              onClick={onClose}
              disabled={busy}
              aria-label="Close duplicate review dialog"
            >
              <CloseIcon />
            </IconButton>
          </Stack>
        </Box>
      </DialogTitle>

      <DialogContent dividers data-testid="duplicates-modal">
        <Stack spacing={2.5}>
          <Box
            aria-label="Duplicate scan summary"
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, 1fr)' },
              gap: 1.5,
            }}
          >
            <KpiCard label="Duplicate Groups" value={String(totalGroups)} />
            <KpiCard
              label="Duplicate Documents"
              value={String(totalDuplicateDocs)}
              valueColor={totalDuplicateDocs > 0 ? 'warning' : 'default'}
            />
            <KpiCard
              label="Nextcloud Safety"
              value="Read-Only (Files Never Deleted)"
              valueColor="success"
            />
          </Box>

          {error ? (
            <Alert severity="error" role="alert">
              {error}
            </Alert>
          ) : null}

          {statusMessage ? (
            <Alert severity="success" role="status">
              {statusMessage}
            </Alert>
          ) : null}

          {loading && groups.length === 0 ? (
            <Box sx={{ p: 4, textAlign: 'center' }}>
              <Typography variant="subtitle1">Scanning documents for duplicates...</Typography>
            </Box>
          ) : groups.length === 0 ? (
            <Alert severity="success" role="status">
              <strong>No duplicate documents detected.</strong> All active documents are unique by
              SHA-256 hash, normalized text, and parsed semantic record.
            </Alert>
          ) : (
            <Stack spacing={2}>
              {groups.map((group) => {
                const matchMeta = getMatchTypeMeta(group.match_type);
                const selectedIds = selectedByGroup[group.group_id] || [];
                const isResolving = resolvingGroupId === group.group_id;
                const isConfirmingRemove = confirmRemoveGroupId === group.group_id;
                const selectedOverridesCount = group.duplicates
                  .filter((d) => selectedIds.includes(d.id))
                  .reduce((sum, d) => sum + (d.overridden_items_count || 0), 0);

                return (
                  <Card
                    key={group.group_id}
                    component="article"
                    data-testid={`duplicate-group-${group.group_id}`}
                  >
                    <Box
                      sx={{
                        px: 2,
                        py: 1.5,
                        bgcolor: 'action.hover',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 1,
                      }}
                    >
                      <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
                        <StatusChip
                          label={matchMeta.label}
                          color={matchMeta.color}
                          variant="filled"
                        />
                        {group.tax_year ? (
                          <StatusChip label={String(group.tax_year)} color="primary" />
                        ) : null}
                        {group.doc_category ? <StatusChip label={group.doc_category} /> : null}
                      </Stack>
                      <Typography variant="caption" color="text.secondary">
                        {group.match_reason}
                      </Typography>
                    </Box>

                    <Divider />

                    <CardContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <Box
                        sx={{
                          p: 2,
                          borderRadius: 1.5,
                          border: 1,
                          borderColor: 'success.main',
                          bgcolor: (theme) =>
                            theme.palette.mode === 'dark'
                              ? 'rgba(52, 211, 153, 0.08)'
                              : 'rgba(21, 128, 61, 0.05)',
                        }}
                      >
                        <Stack
                          direction="row"
                          spacing={0.75}
                          useFlexGap
                          sx={{ mb: 0.75, alignItems: 'center', flexWrap: 'wrap' }}
                        >
                          <StatusChip label="Canonical (Kept)" color="success" variant="filled" />
                          {group.canonical.overridden_items_count > 0 ? (
                            <StatusChip
                              label={`${group.canonical.overridden_items_count} override${
                                group.canonical.overridden_items_count === 1 ? '' : 's'
                              }`}
                              color="info"
                            />
                          ) : null}
                        </Stack>
                        <Typography variant="subtitle2" sx={{ wordBreak: 'break-word' }}>
                          {group.canonical.original_filename}
                        </Typography>
                        {group.canonical.nextcloud_path ? (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            className="mono-value"
                            sx={{ display: 'block', mt: 0.25, wordBreak: 'break-all' }}
                          >
                            {group.canonical.nextcloud_path}
                          </Typography>
                        ) : null}
                        {renderMetaSummary(group.canonical)}
                      </Box>

                      <Box role="group" aria-label="Duplicate candidates">
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{
                            textTransform: 'uppercase',
                            letterSpacing: '0.06em',
                            fontWeight: 700,
                            display: 'block',
                            mb: 1,
                          }}
                        >
                          Duplicate Candidate{group.duplicates.length === 1 ? '' : 's'} (
                          {group.duplicates.length})
                        </Typography>

                        <Stack spacing={1}>
                          {group.duplicates.map((dup) => {
                            const checked = selectedIds.includes(dup.id);
                            return (
                              <Paper
                                key={dup.id}
                                variant="outlined"
                                sx={{
                                  p: 1.5,
                                  display: 'flex',
                                  alignItems: 'flex-start',
                                  gap: 1.25,
                                  cursor: isResolving ? 'default' : 'pointer',
                                }}
                                onClick={() => {
                                  if (!isResolving) {
                                    toggleCandidate(group.group_id, dup.id);
                                  }
                                }}
                              >
                                <Checkbox
                                  size="small"
                                  checked={checked}
                                  disabled={isResolving}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={() => toggleCandidate(group.group_id, dup.id)}
                                  slotProps={{
                                    input: {
                                      'aria-label': `Select duplicate ${dup.original_filename}`,
                                    },
                                  }}
                                  sx={{ mt: -0.5 }}
                                />
                                <Box sx={{ minWidth: 0, flex: 1 }}>
                                  <Stack
                                    direction="row"
                                    spacing={1}
                                    useFlexGap
                                    sx={{ alignItems: 'center', flexWrap: 'wrap' }}
                                  >
                                    <Typography
                                      variant="subtitle2"
                                      sx={{ wordBreak: 'break-word' }}
                                    >
                                      {dup.original_filename}
                                    </Typography>
                                    {dup.overridden_items_count > 0 ? (
                                      <Chip
                                        label={`${dup.overridden_items_count} user override${
                                          dup.overridden_items_count === 1 ? '' : 's'
                                        } will migrate to canonical`}
                                        color="warning"
                                        variant="outlined"
                                        sx={{ fontWeight: 600 }}
                                      />
                                    ) : null}
                                  </Stack>
                                  {dup.nextcloud_path ? (
                                    <Typography
                                      variant="caption"
                                      color="text.secondary"
                                      className="mono-value"
                                      sx={{ display: 'block', mt: 0.25, wordBreak: 'break-all' }}
                                    >
                                      {dup.nextcloud_path}
                                    </Typography>
                                  ) : null}
                                  {renderMetaSummary(dup)}
                                </Box>
                              </Paper>
                            );
                          })}
                        </Stack>
                      </Box>

                      {isConfirmingRemove ? (
                        <Alert
                          severity="warning"
                          role="alert"
                          action={
                            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                              <Button
                                size="small"
                                variant="outlined"
                                color="inherit"
                                onClick={() => setConfirmRemoveGroupId(null)}
                                disabled={isResolving}
                              >
                                Cancel
                              </Button>
                              <Button
                                size="small"
                                variant="contained"
                                color="error"
                                data-testid={`confirm-remove-${group.group_id}`}
                                onClick={() => handleResolveGroup(group, 'remove')}
                                disabled={isResolving}
                              >
                                {isResolving ? 'Removing...' : 'Confirm Remove from DB'}
                              </Button>
                            </Stack>
                          }
                        >
                          <Typography variant="subtitle2">Confirm Remove from Database</Typography>
                          <Typography variant="body2">
                            This deletes {selectedIds.length} duplicate record
                            {selectedIds.length === 1 ? '' : 's'} from the w2fu database only.{' '}
                            {selectedOverridesCount > 0
                              ? `${selectedOverridesCount} user override(s) and audit history will be migrated to the canonical document. `
                              : 'User overrides and audit history are preserved on the canonical document. '}
                            Files stored in Nextcloud are <strong>never</strong> deleted.
                          </Typography>
                        </Alert>
                      ) : null}

                      <Divider />

                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: 1.5,
                        }}
                      >
                        <Typography variant="caption" color="text.secondary">
                          {selectedIds.length} of {group.duplicates.length} duplicate
                          {group.duplicates.length === 1 ? '' : 's'} selected
                        </Typography>
                        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                          <Button
                            size="small"
                            variant="contained"
                            startIcon={<ArchiveOutlinedIcon />}
                            data-testid={`archive-group-${group.group_id}`}
                            disabled={isResolving || selectedIds.length === 0}
                            onClick={() => handleResolveGroup(group, 'archive')}
                          >
                            {isResolving && !isConfirmingRemove
                              ? 'Archiving...'
                              : 'Archive Duplicate(s)'}
                          </Button>
                          <Button
                            size="small"
                            variant="outlined"
                            color="error"
                            startIcon={<DeleteOutlinedIcon />}
                            data-testid={`remove-group-${group.group_id}`}
                            disabled={isResolving || selectedIds.length === 0 || isConfirmingRemove}
                            onClick={() => setConfirmRemoveGroupId(group.group_id)}
                          >
                            Remove from DB
                          </Button>
                        </Stack>
                      </Box>
                    </CardContent>
                  </Card>
                );
              })}
            </Stack>
          )}
        </Stack>
      </DialogContent>

      <DialogActions sx={{ px: 3, py: 2 }}>
        <Button variant="outlined" onClick={onClose} disabled={busy}>
          Close
        </Button>
      </DialogActions>
    </Dialog>
  );
}
