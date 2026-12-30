export type AppTab = 'dashboard' | 'wealth' | 'documents' | 'rsu' | 'planner' | 'settings';
export type OverviewSubTab = 'summary' | 'quarterly' | 'waterfall';
export type WealthSubTab = 'overview' | 'projection';
export type SettingsSectionId =
  'household' | 'accounts' | 'prior' | 'config' | 'mappings' | 'integrations';

export interface AppRouteState {
  tab: AppTab;
  overviewSubTab: OverviewSubTab;
  wealthSubTab: WealthSubTab;
  settingsSection: SettingsSectionId;
  documentId: string | null;
  wealthAccountId: number | null;
}

const VALID_OVERVIEW_SUBTABS = new Set<OverviewSubTab>(['summary', 'quarterly', 'waterfall']);
const VALID_SETTINGS_SECTIONS = new Set<SettingsSectionId>([
  'household',
  'accounts',
  'prior',
  'config',
  'mappings',
  'integrations',
]);
const SAFE_DOC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

function parsePositiveAccountId(raw: string | undefined): number | null {
  if (!raw || !POSITIVE_INT_RE.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export const DEFAULT_ROUTE_STATE: AppRouteState = {
  tab: 'dashboard',
  overviewSubTab: 'summary',
  wealthSubTab: 'overview',
  settingsSection: 'household',
  documentId: null,
  wealthAccountId: null,
};

export function parseAppRoute(pathname: string): AppRouteState {
  const cleaned =
    String(pathname || '/')
      .split(/[?#]/)[0]
      ?.replace(/\/+$/, '') || '/';
  const segments = cleaned.split('/').filter(Boolean);

  if (segments.length === 0) {
    return { ...DEFAULT_ROUTE_STATE };
  }

  const head = segments[0]!.toLowerCase();
  const second = segments[1] ? segments[1].toLowerCase() : '';

  if (head === 'overview') {
    const subTab = VALID_OVERVIEW_SUBTABS.has(second as OverviewSubTab)
      ? (second as OverviewSubTab)
      : 'summary';
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'dashboard',
      overviewSubTab: subTab,
    };
  }

  if (head === 'wealth') {
    if (second === 'projection') {
      return {
        ...DEFAULT_ROUTE_STATE,
        tab: 'wealth',
        wealthSubTab: 'projection',
        wealthAccountId: null,
      };
    }
    const wealthAccountId = second === 'accounts' ? parsePositiveAccountId(segments[2]) : null;
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'wealth',
      wealthSubTab: 'overview',
      wealthAccountId,
    };
  }

  if (head === 'documents') {
    let docId: string | null = null;
    if (segments[1]) {
      try {
        const decoded = decodeURIComponent(segments[1]);
        if (SAFE_DOC_ID_RE.test(decoded)) {
          docId = decoded;
        }
      } catch {
        docId = null;
      }
    }
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'documents',
      documentId: docId,
    };
  }

  if (head === 'rsu') {
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'rsu',
    };
  }

  if (head === 'planner') {
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'planner',
    };
  }

  if (head === 'settings') {
    const normalizedSecond = second === 'connections' ? 'integrations' : second;
    const section = VALID_SETTINGS_SECTIONS.has(normalizedSecond as SettingsSectionId)
      ? (normalizedSecond as SettingsSectionId)
      : 'household';
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'settings',
      settingsSection: section,
    };
  }

  return { ...DEFAULT_ROUTE_STATE };
}

export function buildAppRoutePath(route: Partial<AppRouteState>): string {
  const tab = route.tab ?? 'dashboard';
  if (tab === 'dashboard') {
    const subTab =
      route.overviewSubTab && VALID_OVERVIEW_SUBTABS.has(route.overviewSubTab)
        ? route.overviewSubTab
        : 'summary';
    return `/overview/${subTab}`;
  }
  if (tab === 'wealth') {
    if (route.wealthSubTab === 'projection') {
      return '/wealth/projection';
    }
    if (
      typeof route.wealthAccountId === 'number' &&
      Number.isSafeInteger(route.wealthAccountId) &&
      route.wealthAccountId > 0
    ) {
      return `/wealth/accounts/${route.wealthAccountId}`;
    }
    return '/wealth';
  }
  if (tab === 'documents') {
    if (route.documentId && SAFE_DOC_ID_RE.test(route.documentId)) {
      return `/documents/${encodeURIComponent(route.documentId)}`;
    }
    return '/documents';
  }
  if (tab === 'rsu') {
    return '/rsu';
  }
  if (tab === 'planner') {
    return '/planner';
  }
  if (tab === 'settings') {
    const section =
      route.settingsSection && VALID_SETTINGS_SECTIONS.has(route.settingsSection)
        ? route.settingsSection
        : 'household';
    return `/settings/${section}`;
  }
  return '/overview/summary';
}
