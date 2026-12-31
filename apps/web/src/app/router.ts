export type AppWorkspace = 'taxes' | 'wealth' | 'spends' | 'settings';
export type TaxSubTab = 'overview' | 'documents' | 'rsu' | 'planner';
export type AppTab =
  'dashboard' | 'wealth' | 'spends' | 'documents' | 'rsu' | 'planner' | 'settings';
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

function parseDocumentId(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(raw);
    return SAFE_DOC_ID_RE.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function getWorkspaceForTab(tab: AppTab): AppWorkspace {
  if (tab === 'wealth') {
    return 'wealth';
  }
  if (tab === 'spends') {
    return 'spends';
  }
  if (tab === 'settings') {
    return 'settings';
  }
  return 'taxes';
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
  const third = segments[2] ? segments[2].toLowerCase() : '';

  if (head === 'taxes') {
    if (!second || second === 'overview') {
      const subTab = VALID_OVERVIEW_SUBTABS.has(third as OverviewSubTab)
        ? (third as OverviewSubTab)
        : 'summary';
      return {
        ...DEFAULT_ROUTE_STATE,
        tab: 'dashboard',
        overviewSubTab: subTab,
      };
    }
    if (second === 'documents') {
      return {
        ...DEFAULT_ROUTE_STATE,
        tab: 'documents',
        documentId: parseDocumentId(segments[2]),
      };
    }
    if (second === 'rsu') {
      return {
        ...DEFAULT_ROUTE_STATE,
        tab: 'rsu',
      };
    }
    if (second === 'planner') {
      return {
        ...DEFAULT_ROUTE_STATE,
        tab: 'planner',
      };
    }
    return { ...DEFAULT_ROUTE_STATE };
  }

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

  if (head === 'spends') {
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'spends',
    };
  }

  if (head === 'documents') {
    return {
      ...DEFAULT_ROUTE_STATE,
      tab: 'documents',
      documentId: parseDocumentId(segments[1]),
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
    return `/taxes/overview/${subTab}`;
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
  if (tab === 'spends') {
    return '/spends';
  }
  if (tab === 'documents') {
    if (route.documentId && SAFE_DOC_ID_RE.test(route.documentId)) {
      return `/taxes/documents/${encodeURIComponent(route.documentId)}`;
    }
    return '/taxes/documents';
  }
  if (tab === 'rsu') {
    return '/taxes/rsu';
  }
  if (tab === 'planner') {
    return '/taxes/planner';
  }
  if (tab === 'settings') {
    const section =
      route.settingsSection && VALID_SETTINGS_SECTIONS.has(route.settingsSection)
        ? route.settingsSection
        : 'household';
    return `/settings/${section}`;
  }
  return '/taxes/overview/summary';
}
