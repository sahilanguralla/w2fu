import type { ChipProps } from '@mui/material/Chip';
import type { DocumentSeriesGroup, DocumentStatus } from '@w2fu/shared';

export interface StatusBadgeMeta {
  label: string;
  color: ChipProps['color'];
}

export function formatDocumentStatusBadge(
  status: DocumentStatus | string | null | undefined,
): StatusBadgeMeta {
  switch (status) {
    case 'active':
      return { label: 'Active', color: 'success' };
    case 'archived_user':
      return { label: 'Archived', color: 'default' };
    case 'archived_duplicate':
      return { label: 'Duplicate Archived', color: 'warning' };
    case 'archived_missing_in_nextcloud':
      return { label: 'Missing in Nextcloud', color: 'default' };
    default:
      return { label: status ? String(status) : 'Active', color: 'default' };
  }
}

export function formatSeriesTitle(
  group: Pick<DocumentSeriesGroup, 'category_label' | 'institution'>,
): string {
  const inst = (group.institution ?? '').trim();
  if (inst) {
    return `${group.category_label} · ${inst}`;
  }
  return group.category_label;
}

export function formatSeriesDateSpan(
  group: Pick<DocumentSeriesGroup, 'earliest_period' | 'latest_period' | 'tax_years'>,
): string {
  if (group.earliest_period && group.latest_period) {
    if (group.earliest_period === group.latest_period) {
      return group.earliest_period;
    }
    return `${group.earliest_period} – ${group.latest_period}`;
  }
  if (group.latest_period) {
    return group.latest_period;
  }
  if (group.tax_years.length === 1) {
    return String(group.tax_years[0]);
  }
  if (group.tax_years.length > 1) {
    const oldest = group.tax_years[group.tax_years.length - 1];
    const newest = group.tax_years[0];
    return `${oldest}–${newest}`;
  }
  return 'Unassigned year';
}

export function filterDocumentGroups(
  groups: DocumentSeriesGroup[],
  searchQuery: string,
): DocumentSeriesGroup[] {
  const q = searchQuery.trim().toLowerCase();
  if (!q) {
    return groups;
  }

  const filtered: DocumentSeriesGroup[] = [];
  for (const group of groups) {
    const title = formatSeriesTitle(group).toLowerCase();
    const cat = group.doc_category.toLowerCase();
    const inst = (group.institution ?? '').toLowerCase();
    const groupMatches = title.includes(q) || cat.includes(q) || inst.includes(q);
    if (groupMatches) {
      filtered.push(group);
      continue;
    }

    const matchingMembers = group.documents.filter((member) => {
      const name = String(member.document.original_filename || '').toLowerCase();
      const folder = String(member.document.folder_path || '').toLowerCase();
      const ncPath = String(member.document.nextcloud_path || '').toLowerCase();
      const period = String(member.period_label || '').toLowerCase();
      return name.includes(q) || folder.includes(q) || ncPath.includes(q) || period.includes(q);
    });
    if (matchingMembers.length > 0) {
      filtered.push({
        ...group,
        documents: matchingMembers,
      });
    }
  }
  return filtered;
}

export function findSeriesForDocument(
  groups: DocumentSeriesGroup[],
  docId: string | null,
): DocumentSeriesGroup | null {
  if (!docId) return null;
  return (
    groups.find((group) => group.documents.some((member) => member.document.id === docId)) ?? null
  );
}

export function resolveSelectionAfterRefresh(
  groups: DocumentSeriesGroup[],
  currentDocId: string | null,
  currentSeriesKey: string | null,
): { selectedDocId: string | null; selectedSeriesKey: string | null } {
  if (groups.length === 0) {
    return { selectedDocId: null, selectedSeriesKey: null };
  }

  if (currentDocId) {
    const owningGroup = findSeriesForDocument(groups, currentDocId);
    if (owningGroup) {
      return {
        selectedDocId: currentDocId,
        selectedSeriesKey: owningGroup.series_key,
      };
    }
  }

  if (currentSeriesKey && groups.some((g) => g.series_key === currentSeriesKey)) {
    return {
      selectedDocId: null,
      selectedSeriesKey: currentSeriesKey,
    };
  }

  return {
    selectedDocId: null,
    selectedSeriesKey: groups[0]!.series_key,
  };
}
