import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import SearchIcon from '@mui/icons-material/Search';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import Chip, { type ChipProps } from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import InputAdornment from '@mui/material/InputAdornment';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { DocumentRecord } from '@w2fu/shared';
import type { DocumentYearFilter, OwnerLabels } from '../../api/client';
import { formatBytes, getConfidenceBadge, getExtractionBadge } from '../../shared/formatters';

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
  documents: DocumentRecord[];
  availableYears: number[];
  hasUnassignedYear: boolean;
  selectedYear: DocumentYearFilter;
  onSelectYear: (year: DocumentYearFilter) => void;
  includeArchived: boolean;
  onToggleIncludeArchived: (include: boolean) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  selectedDocId: string | null;
  onSelectDoc: (docId: string) => void;
  ownerLabels?: OwnerLabels;
  loading: boolean;
}

export default function DocumentList({
  documents,
  availableYears,
  hasUnassignedYear,
  selectedYear,
  onSelectYear,
  includeArchived,
  onToggleIncludeArchived,
  searchQuery,
  onSearchChange,
  selectedDocId,
  onSelectDoc,
  ownerLabels,
  loading,
}: DocumentListProps) {
  const OWNER_LABELS: Record<string, string> = {
    ...(ownerLabels || DEFAULT_OWNER_LABELS),
  };

  const filteredDocs = documents.filter((doc) => {
    if (selectedYear === 'unassigned' && doc.tax_year !== null && doc.tax_year !== undefined) {
      return false;
    }
    if (!searchQuery.trim()) {
      return true;
    }
    const q = searchQuery.trim().toLowerCase();
    const name = String(doc.original_filename || '').toLowerCase();
    const folder = String(doc.folder_path || '').toLowerCase();
    const ncPath = String(doc.nextcloud_path || '').toLowerCase();
    return name.includes(q) || folder.includes(q) || ncPath.includes(q);
  });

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
          placeholder="Filter by filename or folder..."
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
              : `${filteredDocs.length} document${filteredDocs.length === 1 ? '' : 's'}`}
          </Typography>
        </Box>
      </Box>

      <Divider />

      {filteredDocs.length === 0 ? (
        <Box sx={{ p: 3, textAlign: 'center' }}>
          <DescriptionOutlinedIcon color="disabled" sx={{ fontSize: 36, mb: 1 }} />
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            No matching documents
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Run Sync Now or upload a PDF to inspect its text and tables.
          </Typography>
        </Box>
      ) : (
        <List disablePadding sx={{ overflowY: 'auto', flex: 1, p: 1 }}>
          {filteredDocs.map((doc) => {
            const isSelected = doc.id === selectedDocId;
            const extBadge = getExtractionBadge(doc.extraction_status);
            const confBadge = doc.parse_status ? getConfidenceBadge(doc.parse_status) : null;
            const ownerLabel = doc.doc_owner ? OWNER_LABELS[doc.doc_owner] || doc.doc_owner : null;
            const statusBadge = confBadge || extBadge;

            return (
              <ListItemButton
                key={doc.id}
                selected={isSelected}
                onClick={() => onSelectDoc(doc.id)}
                sx={{
                  borderRadius: 1.5,
                  mb: 0.5,
                  px: 1.5,
                  py: 1.25,
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 0.75,
                  border: 1,
                  borderColor: isSelected ? 'primary.main' : 'transparent',
                }}
              >
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: isSelected ? 700 : 600,
                    wordBreak: 'break-word',
                    width: '100%',
                  }}
                >
                  {doc.original_filename}
                </Typography>

                <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
                  <Chip
                    label={
                      doc.tax_year !== null && doc.tax_year !== undefined
                        ? String(doc.tax_year)
                        : 'No year'
                    }
                    color="primary"
                    variant="outlined"
                    sx={{ fontWeight: 600 }}
                  />
                  {ownerLabel ? (
                    <Chip
                      label={ownerLabel}
                      color="info"
                      variant="outlined"
                      sx={{ fontWeight: 600 }}
                    />
                  ) : null}
                  <Chip
                    label={statusBadge.label}
                    color={mapBadgeClassToColor(statusBadge.className)}
                    variant="outlined"
                    sx={{ fontWeight: 600 }}
                  />
                  {doc.status === 'archived_missing_in_nextcloud' ? (
                    <Chip label="Archived" variant="outlined" sx={{ fontWeight: 600 }} />
                  ) : doc.status === 'archived_duplicate' ? (
                    <Chip
                      label="Duplicate Archived"
                      color="warning"
                      variant="outlined"
                      sx={{ fontWeight: 600 }}
                    />
                  ) : null}
                </Stack>

                <Typography variant="caption" color="text.secondary">
                  {doc.doc_category ? `${doc.doc_category} · ` : ''}
                  {doc.page_count ?? 0}p · {formatBytes(doc.size_bytes)}
                </Typography>
              </ListItemButton>
            );
          })}
        </List>
      )}
    </Paper>
  );
}
