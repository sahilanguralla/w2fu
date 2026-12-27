import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import PersonOutlinedIcon from '@mui/icons-material/PersonOutlined';
import SearchIcon from '@mui/icons-material/Search';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import Chip, { type ChipProps } from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { DocumentOwnerFilter, DocumentSeriesGroup } from '@w2fu/shared';
import { useState } from 'react';
import type { DocumentYearFilter, OwnerLabels } from '../../api/client';
import { formatBytes, getConfidenceBadge, getExtractionBadge } from '../../shared/formatters';
import {
  filterDocumentGroups,
  formatDocumentStatusBadge,
  formatSeriesDateSpan,
  formatSeriesTitle,
} from './document-list-helpers';

const DEFAULT_OWNER_LABELS: OwnerLabels = {
  user: 'Primary',
  spouse: 'Spouse',
  joint: 'Joint',
};

function mapBadgeClassToColor(className: string): ChipProps['color'] {
  if (className.includes('badge-extracted')) return 'success';
  if (className.includes('badge-scanned') || className.includes('badge-warning')) return 'warning';
  if (className.includes('badge-encrypted') || className.includes('badge-error')) return 'error';
  if (className.includes('badge-info')) return 'info';
  if (className.includes('badge-year')) return 'primary';
  return 'default';
}

export interface DocumentListProps {
  groups: DocumentSeriesGroup[];
  availableYears: number[];
  hasUnassignedYear: boolean;
  availableOwners: ('user' | 'spouse' | 'joint' | 'unassigned')[];
  selectedOwner: DocumentOwnerFilter;
  onSelectOwner: (owner: DocumentOwnerFilter) => void;
  selectedYear: DocumentYearFilter;
  onSelectYear: (year: DocumentYearFilter) => void;
  includeArchived: boolean;
  onToggleIncludeArchived: (include: boolean) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  selectedSeriesKey: string | null;
  onSelectSeries: (seriesKey: string) => void;
  selectedDocId: string | null;
  onSelectDoc: (docId: string) => void;
  ownerLabels?: OwnerLabels;
  loading: boolean;
}

export default function DocumentList({
  groups,
  availableYears,
  hasUnassignedYear,
  availableOwners,
  selectedOwner,
  onSelectOwner,
  selectedYear,
  onSelectYear,
  includeArchived,
  onToggleIncludeArchived,
  searchQuery,
  onSearchChange,
  selectedSeriesKey,
  onSelectSeries,
  selectedDocId,
  onSelectDoc,
  ownerLabels,
  loading,
}: DocumentListProps) {
  const OWNER_LABELS: Record<string, string> = {
    ...(ownerLabels || DEFAULT_OWNER_LABELS),
    unassigned: 'Unassigned',
  };

  const [expandedSeries, setExpandedSeries] = useState<Record<string, boolean>>({});
  const [prevSelectedDocId, setPrevSelectedDocId] = useState<string | null>(selectedDocId);

  // Auto-expand the series containing selectedDocId when a doc is deep-linked or opened from Overview
  if (selectedDocId !== prevSelectedDocId) {
    setPrevSelectedDocId(selectedDocId);
    if (selectedDocId) {
      const ownerGroup = groups.find((g) =>
        g.documents.some((m) => m.document.id === selectedDocId),
      );
      if (ownerGroup && !expandedSeries[ownerGroup.series_key]) {
        setExpandedSeries((prev) => ({ ...prev, [ownerGroup.series_key]: true }));
      }
    }
  }

  const filteredGroups = filterDocumentGroups(groups, searchQuery);
  const hasSearch = searchQuery.trim().length > 0;
  const totalFilteredDocs = filteredGroups.reduce((sum, g) => sum + g.documents.length, 0);
  const totalMissing = filteredGroups.reduce((sum, g) => sum + g.missing_count, 0);

  const ownerOptions: { value: DocumentOwnerFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'user', label: OWNER_LABELS.user || 'Primary' },
    { value: 'spouse', label: OWNER_LABELS.spouse || 'Spouse' },
    { value: 'joint', label: OWNER_LABELS.joint || 'Joint' },
  ];
  if (availableOwners.includes('unassigned')) {
    ownerOptions.push({ value: 'unassigned', label: 'Unassigned' });
  }

  function toggleExpand(seriesKey: string) {
    setExpandedSeries((prev) => ({
      ...prev,
      [seriesKey]: !prev[seriesKey],
    }));
  }

  return (
    <Paper
      component="aside"
      aria-label="Tax documents"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        minWidth: 0,
        maxHeight: { lg: 'calc(100vh - 220px)' },
      }}
    >
      <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        {/* Individual / Owner filter */}
        <Box>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', mb: 0.75 }}>
            <PersonOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
              INDIVIDUAL
            </Typography>
          </Stack>
          <Box
            role="tablist"
            aria-label="Filter by individual"
            data-testid="owner-filter-tabs"
            sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}
          >
            {ownerOptions.map((opt) => (
              <Chip
                key={opt.value}
                label={opt.label}
                role="tab"
                aria-selected={selectedOwner === opt.value}
                clickable
                size="small"
                color={selectedOwner === opt.value ? 'info' : 'default'}
                variant={selectedOwner === opt.value ? 'filled' : 'outlined'}
                onClick={() => onSelectOwner(opt.value)}
                data-testid={`owner-filter-${opt.value}`}
                sx={{ fontWeight: 600 }}
              />
            ))}
          </Box>
        </Box>

        {/* Tax year filter */}
        <Box
          role="tablist"
          aria-label="Filter by tax year"
          sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}
        >
          <Chip
            label="All"
            role="tab"
            aria-selected={selectedYear === 'all'}
            clickable
            size="small"
            color={selectedYear === 'all' ? 'primary' : 'default'}
            variant={selectedYear === 'all' ? 'filled' : 'outlined'}
            onClick={() => onSelectYear('all')}
            sx={{ fontWeight: 600 }}
          />
          {availableYears.map((year) => (
            <Chip
              key={year}
              label={String(year)}
              role="tab"
              aria-selected={selectedYear === year}
              clickable
              size="small"
              color={selectedYear === year ? 'primary' : 'default'}
              variant={selectedYear === year ? 'filled' : 'outlined'}
              onClick={() => onSelectYear(year)}
              sx={{ fontWeight: 600 }}
            />
          ))}
          {hasUnassignedYear ? (
            <Chip
              label="Unassigned"
              role="tab"
              aria-selected={selectedYear === 'unassigned'}
              clickable
              size="small"
              color={selectedYear === 'unassigned' ? 'primary' : 'default'}
              variant={selectedYear === 'unassigned' ? 'filled' : 'outlined'}
              onClick={() => onSelectYear('unassigned')}
              sx={{ fontWeight: 600 }}
            />
          ) : null}
        </Box>

        <TextField
          type="search"
          fullWidth
          size="small"
          placeholder="Filter by type, institution, or file..."
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          slotProps={{
            htmlInput: { 'aria-label': 'Filter documents' },
            input: {
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon fontSize="small" color="action" />
                </InputAdornment>
              ),
            },
          }}
        />

        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 1,
          }}
        >
          <FormControlLabel
            sx={{ m: 0 }}
            control={
              <Checkbox
                size="small"
                checked={includeArchived}
                onChange={(e) => onToggleIncludeArchived(e.target.checked)}
              />
            }
            label={<Typography variant="body2">Include archived</Typography>}
          />
          <Typography variant="caption" color="text.secondary">
            {loading
              ? 'Loading...'
              : `${filteredGroups.length} group${filteredGroups.length === 1 ? '' : 's'} · ${totalFilteredDocs} doc${totalFilteredDocs === 1 ? '' : 's'}${totalMissing > 0 ? ` · ${totalMissing} missing` : ''}`}
          </Typography>
        </Box>
      </Box>

      <Divider />

      {filteredGroups.length === 0 ? (
        <Box sx={{ p: 3, textAlign: 'center' }}>
          <DescriptionOutlinedIcon color="disabled" sx={{ fontSize: 36, mb: 1 }} />
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            No matching documents
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Adjust the individual/year filters, run Sync Now, or upload a PDF.
          </Typography>
        </Box>
      ) : (
        <List
          disablePadding
          sx={{ overflowY: 'auto', flex: 1, p: 1 }}
          data-testid="document-series-list"
        >
          {filteredGroups.map((group) => {
            const isSeriesSelected =
              selectedSeriesKey === group.series_key && selectedDocId === null;
            const containsSelectedDoc =
              selectedDocId !== null &&
              group.documents.some((m) => m.document.id === selectedDocId);
            const isExpanded =
              hasSearch || containsSelectedDoc || Boolean(expandedSeries[group.series_key]);
            const ownerLabel = group.doc_owner
              ? OWNER_LABELS[group.doc_owner] || group.doc_owner
              : 'Unassigned';
            const title = formatSeriesTitle(group);
            const dateSpan = formatSeriesDateSpan(group);

            return (
              <Box
                key={group.series_key}
                data-testid={`series-row-${group.series_key}`}
                sx={{
                  mb: 0.75,
                  borderRadius: 1.5,
                  border: 1,
                  borderColor: isSeriesSelected || containsSelectedDoc ? 'primary.main' : 'divider',
                  bgcolor: isSeriesSelected ? 'action.selected' : 'background.paper',
                  overflow: 'hidden',
                }}
              >
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 0.25,
                    pr: 1,
                    py: 0.5,
                  }}
                >
                  <IconButton
                    size="small"
                    aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${title}`}
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpand(group.series_key)}
                    data-testid={`series-toggle-${group.series_key}`}
                    sx={{ mt: 0.5, ml: 0.25 }}
                  >
                    {isExpanded ? (
                      <ExpandMoreIcon fontSize="small" />
                    ) : (
                      <ChevronRightIcon fontSize="small" />
                    )}
                  </IconButton>

                  <ListItemButton
                    selected={isSeriesSelected}
                    onClick={() => onSelectSeries(group.series_key)}
                    data-testid={`series-header-${group.series_key}`}
                    sx={{
                      borderRadius: 1,
                      px: 1,
                      py: 0.75,
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: 0.5,
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    <Typography
                      variant="body2"
                      sx={{
                        fontWeight: isSeriesSelected || containsSelectedDoc ? 700 : 600,
                        wordBreak: 'break-word',
                        width: '100%',
                      }}
                    >
                      {title}
                    </Typography>

                    <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
                      {selectedOwner === 'all' ? (
                        <Chip
                          size="small"
                          label={ownerLabel}
                          color="info"
                          variant="outlined"
                          sx={{ fontWeight: 600 }}
                        />
                      ) : null}
                      {group.missing_count > 0 ? (
                        <Chip
                          size="small"
                          label={`${group.missing_count} missing`}
                          color="warning"
                          variant="filled"
                          sx={{ fontWeight: 600 }}
                        />
                      ) : group.cadence !== 'none' ? (
                        <Chip
                          size="small"
                          label="Complete"
                          color="success"
                          variant="outlined"
                          sx={{ fontWeight: 600 }}
                        />
                      ) : null}
                      {group.error_count > 0 ? (
                        <Chip
                          size="small"
                          label={`${group.error_count} error`}
                          color="error"
                          variant="outlined"
                          sx={{ fontWeight: 600 }}
                        />
                      ) : null}
                      {group.needs_confirmation_count > 0 ? (
                        <Chip
                          size="small"
                          label={`${group.needs_confirmation_count} review`}
                          color="warning"
                          variant="outlined"
                          sx={{ fontWeight: 600 }}
                        />
                      ) : null}
                    </Stack>

                    <Typography variant="caption" color="text.secondary">
                      {group.active_count} doc{group.active_count === 1 ? '' : 's'}
                      {group.archived_count > 0
                        ? ` (+${group.archived_count} archived)`
                        : ''} · {dateSpan}
                    </Typography>
                  </ListItemButton>
                </Box>

                <Collapse in={isExpanded} timeout="auto" unmountOnExit>
                  <Divider />
                  <List
                    disablePadding
                    sx={{ bgcolor: 'action.hover', py: 0.5, pl: 3.5, pr: 0.75 }}
                    data-testid={`series-sublist-${group.series_key}`}
                  >
                    {group.documents.map((member) => {
                      const doc = member.document;
                      const isDocSelected = doc.id === selectedDocId;
                      const extBadge = getExtractionBadge(doc.extraction_status);
                      const confBadge = doc.parse_status
                        ? getConfidenceBadge(doc.parse_status)
                        : null;
                      const statusBadge = confBadge || extBadge;
                      const docStatusBadge =
                        doc.status !== 'active' ? formatDocumentStatusBadge(doc.status) : null;

                      return (
                        <ListItemButton
                          key={doc.id}
                          selected={isDocSelected}
                          onClick={() => onSelectDoc(doc.id)}
                          data-testid={`series-doc-${doc.id}`}
                          sx={{
                            borderRadius: 1,
                            mb: 0.25,
                            px: 1,
                            py: 0.75,
                            flexDirection: 'column',
                            alignItems: 'flex-start',
                            gap: 0.5,
                            opacity: doc.status !== 'active' ? 0.72 : 1,
                            border: 1,
                            borderColor: isDocSelected ? 'primary.main' : 'transparent',
                          }}
                        >
                          <Typography
                            variant="body2"
                            sx={{
                              fontWeight: isDocSelected ? 700 : 500,
                              wordBreak: 'break-word',
                              width: '100%',
                              fontSize: '0.82rem',
                            }}
                          >
                            {member.period_label ? `${member.period_label} · ` : ''}
                            {doc.original_filename}
                          </Typography>

                          <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
                            <Chip
                              size="small"
                              label={statusBadge.label}
                              color={mapBadgeClassToColor(statusBadge.className)}
                              variant="outlined"
                              sx={{ fontWeight: 600 }}
                            />
                            {docStatusBadge ? (
                              <Chip
                                size="small"
                                label={docStatusBadge.label}
                                color={docStatusBadge.color}
                                variant="outlined"
                                sx={{ fontWeight: 600 }}
                              />
                            ) : null}
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              sx={{ alignSelf: 'center' }}
                            >
                              {doc.page_count ?? 0}p · {formatBytes(doc.size_bytes)}
                            </Typography>
                          </Stack>
                        </ListItemButton>
                      );
                    })}
                  </List>
                </Collapse>
              </Box>
            );
          })}
        </List>
      )}
    </Paper>
  );
}
