import AccountCircleOutlinedIcon from '@mui/icons-material/AccountCircleOutlined';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import CircleIcon from '@mui/icons-material/Circle';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DriveFileMoveIcon from '@mui/icons-material/DriveFileMove';
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import LogoutIcon from '@mui/icons-material/Logout';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import SyncIcon from '@mui/icons-material/Sync';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import Alert from '@mui/material/Alert';
import AppBar from '@mui/material/AppBar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Container from '@mui/material/Container';
import Divider from '@mui/material/Divider';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Toolbar from '@mui/material/Toolbar';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import type {
  DocumentDetailResponse,
  DocumentOwnerFilter,
  DocumentRecord,
  DocumentSeriesGroup,
  DocumentUploadResponse,
  HouseholdSettingsResponse,
  NextcloudConfigResponse,
  ResolveDuplicatesResponse,
} from '@w2fu/shared';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  archiveDocument,
  type AuthenticatedUser,
  clearAuthState,
  deleteDocument,
  type DocumentYearFilter,
  fetchMe,
  fetchNextcloudConfig,
  getDocument,
  getErrorMessage,
  getHouseholdSettings,
  ignoreMissingPeriod,
  isUnauthorizedError,
  listDocumentDuplicates,
  listDocumentGroups,
  logout,
  type OwnerLabels,
  parseAllDocuments,
  reextractDocument,
  restoreDocument,
  triggerSync,
  unignoreMissingPeriod,
  updateDocumentTaxYear,
} from '../api/client';
import LoginView from '../features/auth/LoginView';
import AutoFilingModal from '../features/documents/AutoFilingModal';
import DeleteDocumentDialog from '../features/documents/DeleteDocumentDialog';
import {
  findSeriesForDocument,
  formatSeriesTitle,
  resolveSelectionAfterRefresh,
} from '../features/documents/document-list-helpers';
import DocumentGroupOverview from '../features/documents/DocumentGroupOverview';
import DocumentList from '../features/documents/DocumentList';
import DuplicatesModal from '../features/documents/DuplicatesModal';
import PdfInspector from '../features/documents/PdfInspector';
import ProvenanceDrawer from '../features/documents/ProvenanceDrawer';
import UploadModal from '../features/documents/UploadModal';
import TaxDashboardView from '../features/overview/TaxDashboardView';
import WithholdingPlannerView from '../features/planner/WithholdingPlannerView';
import RsuGrantsView from '../features/rsu/RsuGrantsView';
import SettingsView from '../features/settings/SettingsView';
import SpendsView from '../features/spends/SpendsView';
import WealthView from '../features/wealth/WealthView';
import BrandIcon from '../shared/components/BrandIcon';
import { buildTaxEngineYearOptions, formatTimestamp } from '../shared/formatters';
import {
  type AppTab,
  type AppWorkspace,
  buildAppRoutePath,
  getWorkspaceForTab,
  type OverviewSubTab,
  parseAppRoute,
  type SettingsSectionId,
  type TaxSubTab,
  type WealthSubTab,
} from './router';

interface BannerState {
  type: 'error' | 'success' | 'warning' | 'info';
  text: string;
}

type TaxAppTab = 'dashboard' | 'documents' | 'rsu' | 'planner';

function isTaxAppTab(tab: AppTab): tab is TaxAppTab {
  return tab === 'dashboard' || tab === 'documents' || tab === 'rsu' || tab === 'planner';
}

const TAX_SUB_TABS: { id: TaxAppTab; subTab: TaxSubTab; label: string }[] = [
  { id: 'dashboard', subTab: 'overview', label: 'Overview' },
  { id: 'documents', subTab: 'documents', label: 'Documents' },
  { id: 'rsu', subTab: 'rsu', label: 'RSU Grants' },
  { id: 'planner', subTab: 'planner', label: 'Withholding Planner' },
];

export default function App() {
  const [initialRoute] = useState(() => parseAppRoute(window.location.pathname));
  const [authChecked, setAuthChecked] = useState(false);
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [loginNotice, setLoginNotice] = useState('');
  const [activeTab, setActiveTab] = useState<AppTab>(initialRoute.tab);
  const [lastTaxTab, setLastTaxTab] = useState<TaxAppTab>(() =>
    isTaxAppTab(initialRoute.tab) ? initialRoute.tab : 'dashboard',
  );
  const [overviewSubTab, setOverviewSubTab] = useState<OverviewSubTab>(initialRoute.overviewSubTab);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>(
    initialRoute.settingsSection,
  );
  const [settingsEditAccountId, setSettingsEditAccountId] = useState<number | null>(null);
  const [dashboardYear, setDashboardYear] = useState(2026);
  const [dashboardRefreshToken, setDashboardRefreshToken] = useState(0);

  const [nextcloudConfig, setNextcloudConfig] = useState<NextcloudConfigResponse | null>(null);
  const [householdInfo, setHouseholdInfo] = useState<HouseholdSettingsResponse | null>(null);
  const [checkingConn, setCheckingConn] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [documentGroups, setDocumentGroups] = useState<DocumentSeriesGroup[]>([]);
  const [availableYears, setAvailableYears] = useState<number[]>([]);
  const [hasUnassignedYear, setHasUnassignedYear] = useState(false);
  const [availableOwners, setAvailableOwners] = useState<
    ('user' | 'spouse' | 'joint' | 'unassigned')[]
  >([]);
  const [selectedOwner, setSelectedOwner] = useState<DocumentOwnerFilter>('all');
  const [selectedYear, setSelectedYear] = useState<DocumentYearFilter>('all');
  const [includeArchived, setIncludeArchived] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [loadingDocs, setLoadingDocs] = useState(false);

  const [selectedSeriesKey, setSelectedSeriesKey] = useState<string | null>(null);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(initialRoute.documentId);
  const [wealthAccountId, setWealthAccountId] = useState<number | null>(
    initialRoute.wealthAccountId,
  );
  const [wealthSubTab, setWealthSubTab] = useState<WealthSubTab>(initialRoute.wealthSubTab);
  const [docDetail, setDocDetail] = useState<DocumentDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [revealUnmasked, setRevealUnmasked] = useState(false);
  const [reextracting, setReextracting] = useState(false);
  const [updatingYear, setUpdatingYear] = useState(false);
  const [mutatingDocId, setMutatingDocId] = useState<string | null>(null);
  const [mutatingPeriodKey, setMutatingPeriodKey] = useState<string | null>(null);
  const [deleteTargetDoc, setDeleteTargetDoc] = useState<DocumentRecord | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletingDoc, setDeletingDoc] = useState(false);

  const [showUploadModal, setShowUploadModal] = useState(false);
  const [showAutoFilingModal, setShowAutoFilingModal] = useState(false);
  const [showDuplicatesModal, setShowDuplicatesModal] = useState(false);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [inspectItemId, setInspectItemId] = useState<number | null>(null);
  const [jumpPageNumber, setJumpPageNumber] = useState<number | null>(null);
  const [parsingAll, setParsingAll] = useState(false);
  const [actionsMenuAnchorEl, setActionsMenuAnchorEl] = useState<HTMLElement | null>(null);
  const [userMenuAnchorEl, setUserMenuAnchorEl] = useState<HTMLElement | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);

  const selectedDocIdRef = useRef<string | null>(initialRoute.documentId);
  const selectedSeriesKeyRef = useRef<string | null>(null);
  const wealthAccountIdRef = useRef<number | null>(initialRoute.wealthAccountId);
  const docsReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);

  const actionsMenuOpen = Boolean(actionsMenuAnchorEl);
  const userMenuOpen = Boolean(userMenuAnchorEl);

  const applySelection = useCallback((nextDocId: string | null, nextSeriesKey: string | null) => {
    const normalizedDoc = nextDocId || null;
    const normalizedSeries = nextSeriesKey || null;
    if (normalizedDoc !== selectedDocIdRef.current) {
      selectedDocIdRef.current = normalizedDoc;
      setRevealUnmasked(false);
      setSelectedDocId(normalizedDoc);
    }
    if (normalizedSeries !== selectedSeriesKeyRef.current) {
      selectedSeriesKeyRef.current = normalizedSeries;
      setSelectedSeriesKey(normalizedSeries);
    }
  }, []);

  const syncBrowserUrl = useCallback(
    (
      next: {
        tab?: AppTab;
        overviewSubTab?: OverviewSubTab;
        wealthSubTab?: WealthSubTab;
        settingsSection?: SettingsSectionId;
        documentId?: string | null;
        wealthAccountId?: number | null;
      },
      mode: 'push' | 'replace' = 'push',
    ) => {
      const nextPath = buildAppRoutePath({
        tab: next.tab ?? activeTab,
        overviewSubTab: next.overviewSubTab ?? overviewSubTab,
        wealthSubTab: next.wealthSubTab ?? wealthSubTab,
        settingsSection: next.settingsSection ?? settingsSection,
        documentId: next.documentId !== undefined ? next.documentId : selectedDocIdRef.current,
        wealthAccountId:
          next.wealthAccountId !== undefined ? next.wealthAccountId : wealthAccountIdRef.current,
      });
      if (window.location.pathname === nextPath) {
        return;
      }
      if (mode === 'replace') {
        window.history.replaceState(null, '', nextPath);
      } else {
        window.history.pushState(null, '', nextPath);
      }
    },
    [activeTab, overviewSubTab, settingsSection, wealthSubTab],
  );

  const navigateToTab = useCallback(
    (nextTab: AppTab) => {
      if (isTaxAppTab(nextTab)) {
        setLastTaxTab(nextTab);
      }
      setActiveTab(nextTab);
      syncBrowserUrl({ tab: nextTab }, 'push');
    },
    [syncBrowserUrl],
  );

  const handleWorkspaceChange = useCallback(
    (nextWorkspace: Exclude<AppWorkspace, 'settings'>) => {
      if (nextWorkspace === 'taxes') {
        navigateToTab(lastTaxTab);
        return;
      }
      if (nextWorkspace === 'wealth') {
        navigateToTab('wealth');
        return;
      }
      navigateToTab('spends');
    },
    [lastTaxTab, navigateToTab],
  );

  const handleBrandClick = useCallback(() => {
    setLastTaxTab('dashboard');
    setOverviewSubTab('summary');
    setActiveTab('dashboard');
    syncBrowserUrl({ tab: 'dashboard', overviewSubTab: 'summary' }, 'push');
  }, [syncBrowserUrl]);

  const handleOverviewSubTabChange = useCallback(
    (nextSubTab: OverviewSubTab) => {
      setOverviewSubTab(nextSubTab);
      setLastTaxTab('dashboard');
      if (activeTab !== 'dashboard') {
        setActiveTab('dashboard');
      }
      syncBrowserUrl({ tab: 'dashboard', overviewSubTab: nextSubTab }, 'push');
    },
    [activeTab, syncBrowserUrl],
  );

  const handleSettingsSectionChange = useCallback(
    (nextSection: SettingsSectionId) => {
      setSettingsSection(nextSection);
      if (activeTab !== 'settings') {
        setActiveTab('settings');
      }
      syncBrowserUrl({ tab: 'settings', settingsSection: nextSection }, 'push');
    },
    [activeTab, syncBrowserUrl],
  );

  const handleNavigateAccountsManagement = useCallback(
    (accountId?: number | null) => {
      setSettingsEditAccountId(
        typeof accountId === 'number' && Number.isSafeInteger(accountId) && accountId > 0
          ? accountId
          : null,
      );
      handleSettingsSectionChange('accounts');
    },
    [handleSettingsSectionChange],
  );

  const handleSelectWealthAccount = useCallback(
    (nextAccountId: number | null) => {
      const normalized =
        typeof nextAccountId === 'number' &&
        Number.isSafeInteger(nextAccountId) &&
        nextAccountId > 0
          ? nextAccountId
          : null;
      wealthAccountIdRef.current = normalized;
      setWealthAccountId(normalized);
      setWealthSubTab('overview');
      if (activeTab !== 'wealth') {
        setActiveTab('wealth');
      }
      syncBrowserUrl(
        { tab: 'wealth', wealthSubTab: 'overview', wealthAccountId: normalized },
        'push',
      );
    },
    [activeTab, syncBrowserUrl],
  );

  const handleWealthSubTabChange = useCallback(
    (nextSubTab: WealthSubTab) => {
      setWealthSubTab(nextSubTab);
      if (nextSubTab === 'projection') {
        wealthAccountIdRef.current = null;
        setWealthAccountId(null);
      }
      if (activeTab !== 'wealth') {
        setActiveTab('wealth');
      }
      syncBrowserUrl(
        {
          tab: 'wealth',
          wealthSubTab: nextSubTab,
          wealthAccountId: nextSubTab === 'projection' ? null : wealthAccountIdRef.current,
        },
        'push',
      );
    },
    [activeTab, syncBrowserUrl],
  );

  useEffect(() => {
    if (!user) {
      return undefined;
    }
    syncBrowserUrl({}, 'replace');
    function handlePopState() {
      const parsed = parseAppRoute(window.location.pathname);
      if (isTaxAppTab(parsed.tab)) {
        setLastTaxTab(parsed.tab);
      }
      setActiveTab(parsed.tab);
      if (parsed.tab === 'dashboard') {
        setOverviewSubTab(parsed.overviewSubTab);
      } else if (parsed.tab === 'wealth') {
        wealthAccountIdRef.current = parsed.wealthAccountId;
        setWealthAccountId(parsed.wealthAccountId);
        setWealthSubTab(parsed.wealthSubTab);
      } else if (parsed.tab === 'settings') {
        setSettingsSection(parsed.settingsSection);
      } else if (parsed.tab === 'documents') {
        applySelection(parsed.documentId, selectedSeriesKeyRef.current);
      }
    }
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [user, syncBrowserUrl, applySelection]);

  const handleUnauthorized = useCallback((notice = 'Session expired. Please sign in again.') => {
    docsReqIdRef.current += 1;
    detailReqIdRef.current += 1;
    selectedDocIdRef.current = null;
    selectedSeriesKeyRef.current = null;
    wealthAccountIdRef.current = null;
    clearAuthState();
    setUser(null);
    setWealthAccountId(null);
    setSettingsEditAccountId(null);
    setDocumentGroups([]);
    setAvailableYears([]);
    setHasUnassignedYear(false);
    setAvailableOwners([]);
    setSelectedOwner('all');
    setSelectedYear('all');
    setIncludeArchived(true);
    setSearchQuery('');
    setLoadingDocs(false);
    setLoadingDetail(false);
    setRevealUnmasked(false);
    setSelectedSeriesKey(null);
    setSelectedDocId(null);
    setDocDetail(null);
    setDeleteTargetDoc(null);
    setDeleteError(null);
    setMutatingDocId(null);
    setMutatingPeriodKey(null);
    setNextcloudConfig(null);
    setShowUploadModal(false);
    setShowAutoFilingModal(false);
    setShowDuplicatesModal(false);
    setDuplicateCount(0);
    setInspectItemId(null);
    setJumpPageNumber(null);
    setActionsMenuAnchorEl(null);
    setUserMenuAnchorEl(null);
    setBanner(null);
    setLoginNotice(notice);
  }, []);

  const loadConfig = useCallback(
    async ({ check = true }: { check?: boolean } = {}) => {
      setCheckingConn(true);
      try {
        const cfg = await fetchNextcloudConfig({ check });
        setNextcloudConfig(cfg);
      } catch (err: unknown) {
        if (isUnauthorizedError(err)) {
          handleUnauthorized();
          return;
        }
        setBanner({
          type: 'error',
          text: getErrorMessage(err, 'Failed to load Nextcloud config.'),
        });
      } finally {
        setCheckingConn(false);
      }
    },
    [handleUnauthorized],
  );

  const loadDocuments = useCallback(
    async ({
      year = selectedYear,
      owner = selectedOwner,
      archived = includeArchived,
      selectId = undefined,
      selectSeries = undefined,
    }: {
      year?: DocumentYearFilter;
      owner?: DocumentOwnerFilter;
      archived?: boolean;
      selectId?: string | null;
      selectSeries?: string | null;
    } = {}) => {
      const reqId = ++docsReqIdRef.current;
      setLoadingDocs(true);
      try {
        const res = await listDocumentGroups({
          taxYear: year,
          owner,
          includeArchived: archived,
        });
        if (reqId !== docsReqIdRef.current) {
          return;
        }
        const groups = Array.isArray(res?.groups) ? res.groups : [];
        setDocumentGroups(groups);
        setAvailableYears(Array.isArray(res?.available_years) ? res.available_years : []);
        setHasUnassignedYear(Boolean(res?.has_unassigned_year));
        setAvailableOwners(Array.isArray(res?.available_owners) ? res.available_owners : []);

        const desiredDocId = selectId !== undefined ? selectId : selectedDocIdRef.current;
        const desiredSeries =
          selectSeries !== undefined ? selectSeries : selectedSeriesKeyRef.current;
        const resolved = resolveSelectionAfterRefresh(groups, desiredDocId, desiredSeries);
        applySelection(resolved.selectedDocId, resolved.selectedSeriesKey);
      } catch (err: unknown) {
        if (reqId !== docsReqIdRef.current) {
          return;
        }
        if (isUnauthorizedError(err)) {
          handleUnauthorized();
          return;
        }
        setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load documents.') });
      } finally {
        if (reqId === docsReqIdRef.current) {
          setLoadingDocs(false);
        }
      }
    },
    [applySelection, handleUnauthorized, includeArchived, selectedOwner, selectedYear],
  );

  const loadDocumentDetail = useCallback(
    async (docId: string | null, reveal: boolean) => {
      const reqId = ++detailReqIdRef.current;
      if (!docId) {
        setDocDetail(null);
        setLoadingDetail(false);
        return;
      }
      setLoadingDetail(true);
      try {
        const detail = await getDocument(docId, { reveal });
        if (reqId !== detailReqIdRef.current) {
          return;
        }
        setDocDetail(detail);
      } catch (err: unknown) {
        if (reqId !== detailReqIdRef.current) {
          return;
        }
        if (isUnauthorizedError(err)) {
          handleUnauthorized();
          return;
        }
        setDocDetail(null);
        setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to load PDF inspection.') });
      } finally {
        if (reqId === detailReqIdRef.current) {
          setLoadingDetail(false);
        }
      }
    },
    [handleUnauthorized],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const me = await fetchMe();
        if (!cancelled) {
          setUser(me);
        }
      } catch {
        if (!cancelled) {
          setUser(null);
        }
      } finally {
        if (!cancelled) {
          setAuthChecked(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadHousehold = useCallback(async () => {
    try {
      const info = await getHouseholdSettings();
      setHouseholdInfo(info);
    } catch {
      // keep safe defaults if endpoint unavailable
    }
  }, []);

  const loadDuplicateCount = useCallback(async () => {
    try {
      const res = await listDocumentDuplicates();
      if (typeof res?.total_duplicate_documents === 'number') {
        setDuplicateCount(res.total_duplicate_documents);
      } else if (Array.isArray(res?.groups)) {
        const count = res.groups.reduce(
          (sum, g) => sum + (Array.isArray(g?.duplicates) ? g.duplicates.length : 0),
          0,
        );
        setDuplicateCount(count);
      } else {
        setDuplicateCount(0);
      }
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
      }
      // Keep previous count or 0 if duplicate scan endpoint is unavailable.
    }
  }, [handleUnauthorized]);

  useEffect(() => {
    if (!user) {
      return undefined;
    }
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadConfig({ check: true });
        void loadHousehold();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, loadConfig, loadHousehold]);

  useEffect(() => {
    if (!user || activeTab !== 'documents') {
      return undefined;
    }
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadDuplicateCount();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, activeTab, loadDuplicateCount]);

  useEffect(() => {
    if (!user) {
      return undefined;
    }
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadDocuments({
          year: selectedYear,
          owner: selectedOwner,
          archived: includeArchived,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, selectedYear, selectedOwner, includeArchived, loadDocuments]);

  useEffect(() => {
    if (!user) {
      return undefined;
    }
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        void loadDocumentDetail(selectedDocId, revealUnmasked);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, selectedDocId, revealUnmasked, loadDocumentDetail]);

  function handleAuthenticated(authenticatedUser: AuthenticatedUser) {
    setLoginNotice('');
    setRevealUnmasked(false);
    setUser(authenticatedUser);
  }

  const bumpDashboard = useCallback(() => {
    setDashboardRefreshToken((prev) => prev + 1);
    loadHousehold();
  }, [loadHousehold]);

  function handleSelectSeries(seriesKey: string) {
    setRevealUnmasked(false);
    setJumpPageNumber(null);
    selectedSeriesKeyRef.current = seriesKey;
    setSelectedSeriesKey(seriesKey);
    selectedDocIdRef.current = null;
    setSelectedDocId(null);
    if (activeTab === 'documents') {
      syncBrowserUrl({ tab: 'documents', documentId: null }, 'push');
    }
  }

  function handleSelectDoc(docId: string | null) {
    setRevealUnmasked(false);
    setJumpPageNumber(null);
    const owning = findSeriesForDocument(documentGroups, docId);
    if (owning) {
      selectedSeriesKeyRef.current = owning.series_key;
      setSelectedSeriesKey(owning.series_key);
    }
    selectedDocIdRef.current = docId || null;
    setSelectedDocId(docId || null);
    if (activeTab === 'documents') {
      syncBrowserUrl({ tab: 'documents', documentId: docId || null }, 'push');
    }
  }

  function handleOpenDocumentAtPage(docId: string, pageNum: number | null) {
    if (!docId) {
      return;
    }
    setInspectItemId(null);
    setRevealUnmasked(false);
    setJumpPageNumber(pageNum || 1);
    const owning = findSeriesForDocument(documentGroups, docId);
    if (owning) {
      selectedSeriesKeyRef.current = owning.series_key;
      setSelectedSeriesKey(owning.series_key);
    }
    selectedDocIdRef.current = docId;
    setSelectedDocId(docId);
    setLastTaxTab('documents');
    setActiveTab('documents');
    syncBrowserUrl({ tab: 'documents', documentId: docId }, 'push');
  }

  async function refreshAfterMutation(opts?: { selectId?: string | null }) {
    const prevDocId = opts?.selectId !== undefined ? opts.selectId : selectedDocIdRef.current;
    await Promise.all([
      loadDocuments({
        year: selectedYear,
        owner: selectedOwner,
        archived: includeArchived,
        selectId: opts?.selectId,
      }),
      loadConfig({ check: false }),
      loadDuplicateCount(),
    ]);
    if (prevDocId && selectedDocIdRef.current === prevDocId) {
      await loadDocumentDetail(prevDocId, revealUnmasked);
    }
    bumpDashboard();
  }

  async function handleLogout() {
    try {
      await logout();
    } catch {
      // ignore
    } finally {
      handleUnauthorized('Signed out.');
    }
  }

  async function handleParseAll() {
    setParsingAll(true);
    setBanner(null);
    try {
      const res = await parseAllDocuments({ tax_year: dashboardYear });
      const results = Array.isArray(res?.results) ? res.results : [];
      const errorsList = Array.isArray(res?.errors) ? res.errors : [];
      const errCount =
        errorsList.length > 0
          ? errorsList.length
          : results.filter((r) => r?.parse_result_summary?.parse_status === 'error').length;
      const parsedCount = res?.parsed ?? results.length;
      setBanner({
        type: errCount > 0 ? 'warning' : 'success',
        text: `Parsed ${parsedCount} document(s) for ${dashboardYear}${
          errCount > 0 ? ` (${errCount} error(s))` : ''
        }.`,
      });
      await refreshAfterMutation();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({ type: 'error', text: getErrorMessage(err, 'Batch parse failed.') });
    } finally {
      setParsingAll(false);
    }
  }

  async function handleSyncNow() {
    setSyncing(true);
    setBanner(null);
    try {
      const result = await triggerSync();
      setBanner({
        type: 'success',
        text:
          `Sync complete: ${result.discovered ?? 0} discovered, ` +
          `${result.added ?? 0} added, ${result.updated ?? 0} updated, ` +
          `${result.unchanged ?? 0} unchanged, ${result.archived ?? 0} archived.`,
      });
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      const errDataError =
        err instanceof ApiError &&
        typeof err.data === 'object' &&
        err.data !== null &&
        'error' in err.data &&
        typeof (err.data as { error?: unknown }).error === 'string'
          ? (err.data as { error: string }).error
          : null;
      const syncErr = errDataError || getErrorMessage(err, 'Nextcloud sync failed.');
      setBanner({ type: 'error', text: `Sync failed: ${syncErr}` });
    } finally {
      setSyncing(false);
    }

    const prevDocId = selectedDocIdRef.current;
    await Promise.all([
      loadConfig({ check: true }),
      loadDocuments({ year: selectedYear, owner: selectedOwner, archived: includeArchived }),
      loadDuplicateCount(),
    ]);
    if (prevDocId && selectedDocIdRef.current === prevDocId) {
      await loadDocumentDetail(prevDocId, revealUnmasked);
    }
    bumpDashboard();
  }

  async function handleArchiveDoc(doc: DocumentRecord) {
    setMutatingDocId(doc.id);
    setBanner(null);
    try {
      await archiveDocument(doc.id);
      setBanner({
        type: 'success',
        text: `Archived "${doc.original_filename}". It is excluded from tax calculations and can be restored anytime.`,
      });
      await refreshAfterMutation();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to archive document.') });
    } finally {
      setMutatingDocId(null);
    }
  }

  async function handleRestoreDoc(doc: DocumentRecord) {
    setMutatingDocId(doc.id);
    setBanner(null);
    try {
      await restoreDocument(doc.id);
      setBanner({
        type: 'success',
        text: `Restored "${doc.original_filename}" to active documents.`,
      });
      await refreshAfterMutation();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to restore document.') });
    } finally {
      setMutatingDocId(null);
    }
  }

  function handleRequestDeleteDoc(doc: DocumentRecord) {
    setDeleteError(null);
    setDeleteTargetDoc(doc);
  }

  async function handleConfirmDeleteDoc(doc: DocumentRecord) {
    setDeletingDoc(true);
    setMutatingDocId(doc.id);
    setDeleteError(null);
    setBanner(null);
    try {
      const res = await deleteDocument(doc.id);
      setDeleteTargetDoc(null);
      setDeleteError(null);
      const nextDocId = selectedDocIdRef.current === doc.id ? null : selectedDocIdRef.current;
      if (selectedDocIdRef.current === doc.id) {
        selectedDocIdRef.current = null;
        setSelectedDocId(null);
        setDocDetail(null);
        syncBrowserUrl({ tab: 'documents', documentId: null }, 'replace');
      }
      const ncNote = res.nextcloud_deleted
        ? ' and removed from Nextcloud'
        : res.nextcloud_already_missing
          ? ' (already absent in Nextcloud)'
          : '';
      setBanner({
        type: 'success',
        text: `Permanently deleted "${doc.original_filename}"${ncNote}.`,
      });
      await refreshAfterMutation({ selectId: nextDocId });
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      const msg = getErrorMessage(err, 'Failed to delete document.');
      setDeleteError(msg);
      setBanner({
        type: 'error',
        text: msg,
      });
    } finally {
      setDeletingDoc(false);
      setMutatingDocId(null);
    }
  }

  async function handleIgnoreMissingPeriod(seriesKey: string, taxYear: number, periodKey: string) {
    const busyKey = `${seriesKey}:${taxYear}:${periodKey}`;
    setMutatingPeriodKey(busyKey);
    setBanner(null);
    try {
      await ignoreMissingPeriod({
        series_key: seriesKey,
        tax_year: taxYear,
        period_key: periodKey,
      });
      setBanner({
        type: 'info',
        text: `Ignored missing period ${periodKey}. You can restore it anytime from this group.`,
      });
      await refreshAfterMutation();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to ignore missing period.') });
    } finally {
      setMutatingPeriodKey(null);
    }
  }

  async function handleUnignoreMissingPeriod(
    seriesKey: string,
    taxYear: number,
    periodKey: string,
  ) {
    const busyKey = `${seriesKey}:${taxYear}:${periodKey}`;
    setMutatingPeriodKey(busyKey);
    setBanner(null);
    try {
      const res = await unignoreMissingPeriod({
        series_key: seriesKey,
        tax_year: taxYear,
        period_key: periodKey,
      });
      setBanner({
        type: 'info',
        text: res.removed
          ? `Restored missing-period tracking for ${periodKey}.`
          : `No ignored entry found for ${periodKey} in ${taxYear}.`,
      });
      await refreshAfterMutation();
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Failed to restore missing period.'),
      });
    } finally {
      setMutatingPeriodKey(null);
    }
  }

  async function handleReextract(docId: string) {
    setReextracting(true);
    setBanner(null);
    try {
      await reextractDocument(docId);
      await loadDocuments({
        year: selectedYear,
        owner: selectedOwner,
        archived: includeArchived,
        selectId: docId,
      });
      await loadDocumentDetail(docId, revealUnmasked);
      bumpDashboard();
      setBanner({ type: 'success', text: 'PDF re-extraction complete.' });
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({ type: 'error', text: getErrorMessage(err, 'Re-extraction failed.') });
    } finally {
      setReextracting(false);
    }
  }

  async function handleUpdateTaxYear(docId: string, nextYear: number | null) {
    setUpdatingYear(true);
    setBanner(null);
    try {
      const res = await updateDocumentTaxYear(docId, nextYear);
      const updatedDoc = res?.document;
      if (updatedDoc) {
        setDocDetail((prev) => (prev ? { ...prev, document: updatedDoc } : prev));
      }
      await loadDocuments({
        year: selectedYear,
        owner: selectedOwner,
        archived: includeArchived,
        selectId: docId,
      });
      bumpDashboard();
      setBanner({
        type: 'success',
        text: `Updated tax year to ${nextYear !== null ? nextYear : 'Unassigned'}.`,
      });
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to update tax year.') });
    } finally {
      setUpdatingYear(false);
    }
  }

  async function handleUploaded(uploadedDoc: DocumentUploadResponse) {
    setShowUploadModal(false);
    const prevDocId = selectedDocIdRef.current;
    const uploadedId = uploadedDoc?.id || null;

    setRevealUnmasked(false);
    if (uploadedId !== prevDocId) {
      selectedDocIdRef.current = uploadedId;
      setSelectedDocId(uploadedId);
    }

    const targetYear =
      selectedYear !== 'all' && uploadedDoc?.tax_year !== selectedYear ? 'all' : selectedYear;

    const parseMeta =
      uploadedDoc?.parse_metadata_json && typeof uploadedDoc.parse_metadata_json === 'object'
        ? uploadedDoc.parse_metadata_json
        : null;
    const blockedReason =
      typeof parseMeta?.blocked_reason === 'string' && parseMeta.blocked_reason.trim()
        ? parseMeta.blocked_reason.trim()
        : null;

    if (uploadedDoc?.duplicate) {
      setBanner({
        type: 'info',
        text: `Matched existing active PDF "${uploadedDoc.original_filename}" by SHA-256.`,
      });
    } else if (uploadedDoc?.parse_status === 'error' && blockedReason) {
      setBanner({
        type: 'error',
        text: `Blocked "${uploadedDoc.original_filename}": ${blockedReason}`,
      });
    } else if (uploadedDoc?.semantic_duplicate_of) {
      setBanner({
        type: 'warning',
        text: `Uploaded "${uploadedDoc.original_filename}", which appears to be a semantic duplicate of an existing document. Open "Review Duplicates" in Documents to inspect and resolve.`,
      });
    } else {
      setBanner({
        type: 'success',
        text: `Uploaded and inspected "${uploadedDoc?.original_filename || 'PDF'}".`,
      });
    }
    loadDuplicateCount();

    try {
      if (targetYear !== selectedYear) {
        setSelectedYear(targetYear);
      } else {
        await loadDocuments({
          year: targetYear,
          owner: selectedOwner,
          archived: includeArchived,
          selectId: uploadedId,
        });
      }

      if (uploadedId && uploadedId === prevDocId) {
        await loadDocumentDetail(uploadedId, false);
      }
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) {
        handleUnauthorized();
        return;
      }
      setBanner({
        type: 'error',
        text: getErrorMessage(err, 'Uploaded PDF, but failed to refresh document list.'),
      });
    }
  }

  if (!authChecked) {
    return (
      <Box
        component="main"
        sx={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          p: 2,
          bgcolor: 'background.default',
        }}
      >
        <Card sx={{ maxWidth: 340, width: '100%' }}>
          <CardContent>
            <Stack spacing={1.5} sx={{ alignItems: 'center', py: 2 }}>
              <CircularProgress size={28} />
              <Typography variant="body2" color="text.secondary">
                Checking session...
              </Typography>
            </Stack>
          </CardContent>
        </Card>
      </Box>
    );
  }

  if (!user) {
    return <LoginView initialNotice={loginNotice} onAuthenticated={handleAuthenticated} />;
  }

  const conn = nextcloudConfig?.connection || null;
  const connColor: 'default' | 'success' | 'error' = checkingConn
    ? 'default'
    : conn?.reachable
      ? 'success'
      : conn
        ? 'error'
        : 'default';
  const connLabel = checkingConn
    ? 'Nextcloud: Checking...'
    : conn?.reachable
      ? 'Nextcloud: Connected'
      : conn
        ? 'Nextcloud: Unreachable'
        : 'Nextcloud: Unknown';
  const connTooltip =
    conn?.error || `Click to check ${nextcloudConfig?.nextcloud_tax_path || '/Taxes'}`;
  const yearOptions = buildTaxEngineYearOptions(dashboardYear);
  const ownersCfg = householdInfo?.settings?.owners;
  const ownerLabels: OwnerLabels = {
    user: ownersCfg?.user?.display_name || 'Primary',
    spouse: ownersCfg?.spouse?.display_name || 'Spouse',
    joint: ownersCfg?.joint?.display_name || 'Joint',
  };
  const filingStatusLabel = String(householdInfo?.settings?.filing_status || 'mfj').toUpperCase();
  const activeStatesList = Array.isArray(householdInfo?.active_states)
    ? householdInfo.active_states
    : [];
  const topbarStatesLabel =
    activeStatesList.length > 0
      ? `${filingStatusLabel} · Federal, ${activeStatesList.join(', ')}`
      : `${filingStatusLabel} · Federal (Auto-Detect States)`;

  const latestSync = nextcloudConfig?.latest_sync_run || null;
  const syncStats = latestSync?.stats_json || null;
  const activeWorkspace = getWorkspaceForTab(activeTab);

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        flexDirection: 'column',
        bgcolor: 'background.default',
        maxWidth: '100%',
      }}
    >
      <AppBar
        position="sticky"
        color="default"
        elevation={0}
        sx={{
          borderBottom: 1,
          borderColor: 'divider',
        }}
      >
        <Container maxWidth="xl" disableGutters>
          <Toolbar
            sx={{
              px: { xs: 1.5, sm: 2.5 },
              py: { xs: 0.75, md: 1 },
              display: 'grid',
              gridTemplateColumns: { xs: 'auto 1fr', md: '1fr auto 1fr' },
              alignItems: 'center',
              columnGap: 1.5,
              rowGap: { xs: 0.75, md: 0 },
              minHeight: { xs: 56, sm: 64 },
            }}
          >
            <Box sx={{ justifySelf: 'start', minWidth: 0 }}>
              <ButtonBase
                type="button"
                onClick={handleBrandClick}
                aria-label="w2fu Taxes Overview"
                data-testid="header-brand-btn"
                sx={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 1,
                  borderRadius: 1.5,
                  px: 0.5,
                  py: 0.25,
                  color: 'inherit',
                }}
              >
                <BrandIcon size={32} />
                <Typography
                  variant="h6"
                  component="h1"
                  className="topbar-title"
                  sx={{ lineHeight: 1.15, fontSize: '1.1rem', fontWeight: 700 }}
                >
                  w2fu
                </Typography>
              </ButtonBase>
            </Box>

            <Box
              component="nav"
              aria-label="Primary workspaces"
              sx={{
                justifySelf: 'center',
                gridColumn: { xs: '1 / -1', md: 'auto' },
                order: { xs: 3, md: 2 },
                maxWidth: '100%',
              }}
            >
              <ToggleButtonGroup
                exclusive
                size="small"
                value={activeWorkspace === 'settings' ? null : activeWorkspace}
                onChange={(_e, next: 'taxes' | 'wealth' | 'spends' | null) => {
                  if (next) {
                    handleWorkspaceChange(next);
                  }
                }}
                aria-label="Primary workspaces"
                sx={{
                  p: 0.375,
                  borderRadius: 999,
                  bgcolor: 'rgba(128, 128, 128, 0.14)',
                  border: 1,
                  borderColor: 'divider',
                  '& .MuiToggleButtonGroup-grouped': {
                    border: 0,
                    borderRadius: '999px !important',
                    px: { xs: 1.5, sm: 2.25 },
                    py: 0.5,
                    fontWeight: 600,
                    fontSize: '0.85rem',
                    lineHeight: 1.35,
                    color: 'inherit',
                    opacity: 0.84,
                    textTransform: 'none',
                    '&:hover': {
                      opacity: 1,
                      bgcolor: 'rgba(128, 128, 128, 0.16)',
                    },
                    '&.Mui-selected': {
                      opacity: 1,
                      bgcolor: 'primary.main',
                      color: 'primary.contrastText',
                      '&:hover': {
                        bgcolor: 'primary.dark',
                      },
                    },
                  },
                }}
              >
                <ToggleButton value="taxes" data-testid="workspace-pill-taxes">
                  Taxes
                </ToggleButton>
                <ToggleButton value="wealth" data-testid="workspace-pill-wealth">
                  Wealth
                </ToggleButton>
                <ToggleButton value="spends" data-testid="workspace-pill-spends">
                  Spends
                </ToggleButton>
              </ToggleButtonGroup>
            </Box>

            <Stack
              direction="row"
              spacing={0.75}
              useFlexGap
              className="topbar-actions"
              sx={{
                justifySelf: 'end',
                order: { xs: 2, md: 3 },
                alignItems: 'center',
                flexWrap: 'nowrap',
                minWidth: 0,
              }}
            >
              {revealUnmasked ? (
                <Button
                  type="button"
                  className="pii-warning-btn"
                  variant="contained"
                  color="warning"
                  size="small"
                  startIcon={<VisibilityOffIcon />}
                  onClick={() => setRevealUnmasked(false)}
                  title="Click to re-mask SSNs and account numbers"
                  sx={{ whiteSpace: 'nowrap' }}
                >
                  <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>
                    PII Unmasked · Mask
                  </Box>
                  <Box component="span" sx={{ display: { xs: 'inline', sm: 'none' } }}>
                    Mask PII
                  </Box>
                </Button>
              ) : null}

              <Button
                type="button"
                variant={activeWorkspace === 'settings' ? 'contained' : 'text'}
                color={activeWorkspace === 'settings' ? 'primary' : 'inherit'}
                size="small"
                startIcon={<SettingsOutlinedIcon />}
                data-testid="header-settings-btn"
                aria-current={activeWorkspace === 'settings' ? 'page' : undefined}
                onClick={() => navigateToTab('settings')}
                sx={{ whiteSpace: 'nowrap', minWidth: 0, px: { xs: 1, sm: 1.5 } }}
              >
                Settings
              </Button>

              <Button
                type="button"
                variant="outlined"
                color="inherit"
                size="small"
                startIcon={<AccountCircleOutlinedIcon />}
                endIcon={<KeyboardArrowDownIcon />}
                data-testid="header-user-menu-btn"
                aria-controls={userMenuOpen ? 'header-user-menu' : undefined}
                aria-haspopup="menu"
                aria-expanded={userMenuOpen ? 'true' : undefined}
                onClick={(e) => setUserMenuAnchorEl(e.currentTarget)}
                sx={{
                  minWidth: 0,
                  maxWidth: { xs: 120, sm: 180 },
                  px: { xs: 1, sm: 1.25 },
                  borderColor: 'divider',
                }}
              >
                <Box
                  component="span"
                  sx={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {user.username}
                </Box>
              </Button>

              <Menu
                id="header-user-menu"
                anchorEl={userMenuAnchorEl}
                open={userMenuOpen}
                onClose={() => setUserMenuAnchorEl(null)}
                anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
                transformOrigin={{ vertical: 'top', horizontal: 'right' }}
              >
                <Box sx={{ px: 2, py: 0.75 }}>
                  <Typography variant="caption" color="text.secondary">
                    Signed in as {user.username}
                  </Typography>
                </Box>
                <Divider />
                <MenuItem
                  onClick={() => {
                    setUserMenuAnchorEl(null);
                    navigateToTab('settings');
                  }}
                >
                  <ListItemIcon>
                    <SettingsOutlinedIcon fontSize="small" />
                  </ListItemIcon>
                  <ListItemText>Settings</ListItemText>
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    setUserMenuAnchorEl(null);
                    handleLogout();
                  }}
                >
                  <ListItemIcon>
                    <LogoutIcon fontSize="small" />
                  </ListItemIcon>
                  <ListItemText>Sign Out</ListItemText>
                </MenuItem>
              </Menu>
            </Stack>
          </Toolbar>
        </Container>
      </AppBar>

      {banner ? (
        <Container maxWidth="xl" sx={{ pt: 2 }}>
          <Alert severity={banner.type} onClose={() => setBanner(null)} role="status">
            {banner.text}
          </Alert>
        </Container>
      ) : null}

      <Container maxWidth="xl" sx={{ py: 2.5, flex: 1, minWidth: 0 }}>
        {activeWorkspace === 'taxes' ? (
          <Paper
            component="section"
            aria-label="Taxes navigation and actions"
            data-testid="taxes-subnav-card"
            sx={{ px: 1.5, pt: 0.5, pb: { xs: 1, lg: 0.5 }, mb: 2, minWidth: 0 }}
          >
            <Stack
              direction={{ xs: 'column', lg: 'row' }}
              spacing={1}
              sx={{
                alignItems: { xs: 'stretch', lg: 'center' },
                justifyContent: 'space-between',
                minWidth: 0,
              }}
            >
              <Tabs
                value={activeTab}
                onChange={(_e, nextTab: TaxAppTab) => navigateToTab(nextTab)}
                variant="scrollable"
                scrollButtons="auto"
                aria-label="Taxes workspace sections"
                sx={{ minWidth: 0 }}
              >
                {TAX_SUB_TABS.map((taxTab) => (
                  <Tab
                    key={taxTab.id}
                    value={taxTab.id}
                    label={taxTab.label}
                    className="nav-tab taxes-subtab"
                    data-testid={`tax-subtab-${taxTab.subTab}`}
                  />
                ))}
              </Tabs>

              <Stack
                direction="row"
                spacing={1}
                useFlexGap
                sx={{
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  justifyContent: { xs: 'flex-start', lg: 'flex-end' },
                  minWidth: 0,
                }}
              >
                <Typography
                  variant="caption"
                  color="text.secondary"
                  data-testid="taxes-states-label"
                  sx={{ fontWeight: 500 }}
                >
                  {topbarStatesLabel}
                </Typography>

                <Select<number>
                  size="small"
                  value={dashboardYear}
                  onChange={(e) => setDashboardYear(Number(e.target.value))}
                  aria-label="Global tax year"
                  data-testid="topbar-year-select"
                  inputProps={{ 'aria-label': 'Global tax year' }}
                  sx={{
                    minWidth: 88,
                    bgcolor: 'background.paper',
                    color: 'text.primary',
                    fontWeight: 600,
                  }}
                >
                  {yearOptions.map((y) => (
                    <MenuItem key={y} value={y}>
                      {y}
                    </MenuItem>
                  ))}
                </Select>

                <Tooltip title={connTooltip}>
                  <span>
                    <Chip
                      clickable
                      disabled={checkingConn}
                      onClick={() => loadConfig({ check: true })}
                      color={connColor}
                      variant="outlined"
                      data-testid="taxes-nextcloud-chip"
                      icon={<CircleIcon sx={{ fontSize: '10px !important' }} />}
                      label={connLabel}
                      sx={{
                        bgcolor: 'background.paper',
                        fontWeight: 600,
                      }}
                    />
                  </span>
                </Tooltip>

                <Button
                  type="button"
                  variant="contained"
                  size="small"
                  data-testid="taxes-upload-btn"
                  startIcon={<CloudUploadIcon />}
                  onClick={() => {
                    setActionsMenuAnchorEl(null);
                    setShowUploadModal(true);
                  }}
                >
                  Upload PDF
                </Button>

                <Button
                  type="button"
                  variant="outlined"
                  color="inherit"
                  size="small"
                  data-testid="taxes-actions-btn"
                  endIcon={<KeyboardArrowDownIcon />}
                  aria-controls={actionsMenuOpen ? 'taxes-actions-menu' : undefined}
                  aria-haspopup="menu"
                  aria-expanded={actionsMenuOpen ? 'true' : undefined}
                  onClick={(e) => setActionsMenuAnchorEl(e.currentTarget)}
                >
                  Actions
                </Button>

                <Menu
                  id="taxes-actions-menu"
                  anchorEl={actionsMenuAnchorEl}
                  open={actionsMenuOpen}
                  onClose={() => setActionsMenuAnchorEl(null)}
                  anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
                  transformOrigin={{ vertical: 'top', horizontal: 'right' }}
                >
                  <MenuItem
                    disabled={syncing}
                    onClick={() => {
                      setActionsMenuAnchorEl(null);
                      handleSyncNow();
                    }}
                  >
                    <ListItemIcon>
                      <SyncIcon fontSize="small" />
                    </ListItemIcon>
                    <ListItemText>
                      {syncing ? 'Syncing Nextcloud...' : 'Sync Nextcloud Now'}
                    </ListItemText>
                  </MenuItem>
                  <MenuItem
                    disabled={parsingAll}
                    onClick={() => {
                      setActionsMenuAnchorEl(null);
                      handleParseAll();
                    }}
                  >
                    <ListItemIcon>
                      <AutoFixHighIcon fontSize="small" />
                    </ListItemIcon>
                    <ListItemText>
                      {parsingAll ? 'Parsing Docs...' : `Parse ${dashboardYear} Docs`}
                    </ListItemText>
                  </MenuItem>
                  <MenuItem
                    onClick={() => {
                      setActionsMenuAnchorEl(null);
                      setShowAutoFilingModal(true);
                    }}
                  >
                    <ListItemIcon>
                      <DriveFileMoveIcon fontSize="small" />
                    </ListItemIcon>
                    <ListItemText>Auto-File Nextcloud</ListItemText>
                  </MenuItem>
                  <MenuItem
                    onClick={() => {
                      setActionsMenuAnchorEl(null);
                      setShowDuplicatesModal(true);
                    }}
                  >
                    <ListItemIcon>
                      <ContentCopyIcon fontSize="small" />
                    </ListItemIcon>
                    <ListItemText>
                      Review Duplicates{duplicateCount > 0 ? ` (${duplicateCount})` : ''}
                    </ListItemText>
                  </MenuItem>
                </Menu>
              </Stack>
            </Stack>
          </Paper>
        ) : null}

        {activeTab === 'dashboard' ? (
          <Box component="main">
            <TaxDashboardView
              taxYear={dashboardYear}
              subTab={overviewSubTab}
              onSubTabChange={handleOverviewSubTabChange}
              onInspectItem={(itemId) => setInspectItemId(itemId)}
              onOpenDocument={handleOpenDocumentAtPage}
              refreshToken={dashboardRefreshToken}
            />
          </Box>
        ) : activeTab === 'wealth' ? (
          <Box component="main">
            <WealthView
              subTab={wealthSubTab}
              onSubTabChange={handleWealthSubTabChange}
              selectedAccountId={wealthAccountId}
              onSelectAccount={handleSelectWealthAccount}
              ownerLabels={ownerLabels}
              onNavigateAccounts={handleNavigateAccountsManagement}
              onNavigateIntegrations={() => handleSettingsSectionChange('integrations')}
              onUnauthorized={() => handleUnauthorized()}
            />
          </Box>
        ) : activeTab === 'spends' ? (
          <Box component="main">
            <SpendsView
              ownerLabels={ownerLabels}
              onNavigateIntegrations={() => handleSettingsSectionChange('integrations')}
              onUnauthorized={() => handleUnauthorized()}
            />
          </Box>
        ) : activeTab === 'documents' ? (
          <Stack spacing={2}>
            <Paper
              component="section"
              className="documents-sync-bar"
              aria-label="Nextcloud sync status and actions"
              sx={{
                p: 1.5,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 1.5,
              }}
            >
              <Stack
                direction="row"
                spacing={1.25}
                useFlexGap
                sx={{ alignItems: 'center', flexWrap: 'wrap', minWidth: 0 }}
              >
                <Chip
                  color={connColor}
                  variant="outlined"
                  icon={<CircleIcon sx={{ fontSize: '10px !important' }} />}
                  label={connLabel}
                  sx={{ fontWeight: 600 }}
                />
                <Typography variant="body2" color="text.secondary">
                  Path:{' '}
                  <Box component="span" className="mono-value" sx={{ color: 'text.primary' }}>
                    {nextcloudConfig?.nextcloud_tax_path || '/Taxes'}
                  </Box>
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  Last sync:{' '}
                  {latestSync
                    ? `${formatTimestamp(latestSync.finished_at || latestSync.started_at)} (${
                        latestSync.trigger
                      })`
                    : 'Never'}
                </Typography>
                {latestSync?.status && latestSync.status !== 'success' ? (
                  <Chip
                    label={`Last run: ${latestSync.status}`}
                    color={latestSync.status === 'error' ? 'error' : 'default'}
                    variant="outlined"
                  />
                ) : null}
                {syncStats ? (
                  <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
                    <Chip label={`Found: ${syncStats.discovered ?? 0}`} variant="outlined" />
                    <Chip label={`Added: ${syncStats.added ?? 0}`} variant="outlined" />
                    <Chip label={`Updated: ${syncStats.updated ?? 0}`} variant="outlined" />
                    {(syncStats.archived ?? 0) > 0 ? (
                      <Chip label={`Archived: ${syncStats.archived}`} variant="outlined" />
                    ) : null}
                    {(syncStats.errors ?? 0) > 0 ? (
                      <Chip
                        label={`Errors: ${syncStats.errors}`}
                        color="error"
                        variant="outlined"
                      />
                    ) : null}
                  </Stack>
                ) : null}
              </Stack>

              <Stack
                direction="row"
                spacing={1}
                useFlexGap
                sx={{ alignItems: 'center', flexWrap: 'wrap' }}
              >
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  data-testid="review-duplicates-btn"
                  onClick={() => setShowDuplicatesModal(true)}
                >
                  <span>Review Duplicates</span>
                  {duplicateCount > 0 ? (
                    <Box
                      component="span"
                      data-testid="duplicates-count-badge"
                      sx={{
                        ml: 0.75,
                        px: 0.75,
                        py: 0.125,
                        borderRadius: 10,
                        bgcolor: 'warning.main',
                        color: 'warning.contrastText',
                        fontSize: '0.72rem',
                        fontWeight: 700,
                        lineHeight: 1.4,
                        display: 'inline-flex',
                        alignItems: 'center',
                      }}
                    >
                      {duplicateCount}
                    </Box>
                  ) : null}
                </Button>
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  onClick={handleSyncNow}
                  disabled={syncing}
                >
                  {syncing ? 'Syncing...' : 'Sync Now'}
                </Button>
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  onClick={() => setShowAutoFilingModal(true)}
                >
                  Auto-File
                </Button>
                <Button
                  type="button"
                  variant="contained"
                  size="small"
                  onClick={() => setShowUploadModal(true)}
                >
                  Upload PDF
                </Button>
              </Stack>
            </Paper>

            {latestSync?.error_message ? (
              <Alert severity="error" role="status">
                Last sync error: {latestSync.error_message}
              </Alert>
            ) : null}

            <Box
              component="main"
              sx={{
                display: 'grid',
                gridTemplateColumns: {
                  xs: 'minmax(0, 1fr)',
                  lg: 'minmax(300px, 380px) minmax(0, 1fr)',
                },
                gap: 2,
                alignItems: 'start',
              }}
            >
              <Box sx={{ minWidth: 0 }}>
                <DocumentList
                  groups={documentGroups}
                  availableYears={availableYears}
                  hasUnassignedYear={hasUnassignedYear}
                  availableOwners={availableOwners}
                  selectedOwner={selectedOwner}
                  onSelectOwner={setSelectedOwner}
                  selectedYear={selectedYear}
                  onSelectYear={setSelectedYear}
                  includeArchived={includeArchived}
                  onToggleIncludeArchived={setIncludeArchived}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  selectedSeriesKey={selectedSeriesKey}
                  onSelectSeries={handleSelectSeries}
                  selectedDocId={selectedDocId}
                  onSelectDoc={handleSelectDoc}
                  ownerLabels={ownerLabels}
                  loading={loadingDocs}
                />
              </Box>

              <Box sx={{ minWidth: 0 }}>
                {selectedDocId ? (
                  <PdfInspector
                    selectedDocId={selectedDocId}
                    detail={docDetail}
                    loading={loadingDetail}
                    revealUnmasked={revealUnmasked}
                    onToggleReveal={setRevealUnmasked}
                    onReextract={handleReextract}
                    reextracting={reextracting}
                    onUpdateTaxYear={handleUpdateTaxYear}
                    updatingYear={updatingYear}
                    initialPageNumber={jumpPageNumber}
                    onParsed={() => refreshAfterMutation()}
                    onInspectItem={(itemId) => setInspectItemId(itemId)}
                    seriesTitle={(() => {
                      const grp =
                        findSeriesForDocument(documentGroups, selectedDocId) ??
                        documentGroups.find((g) => g.series_key === selectedSeriesKey) ??
                        null;
                      return grp ? formatSeriesTitle(grp) : null;
                    })()}
                    onBackToSeries={
                      selectedSeriesKey ? () => handleSelectSeries(selectedSeriesKey) : undefined
                    }
                    onArchiveDoc={handleArchiveDoc}
                    onRestoreDoc={handleRestoreDoc}
                    onRequestDeleteDoc={handleRequestDeleteDoc}
                    mutatingDocId={mutatingDocId}
                  />
                ) : (
                  <DocumentGroupOverview
                    group={
                      documentGroups.find((g) => g.series_key === selectedSeriesKey) ??
                      documentGroups[0] ??
                      null
                    }
                    ownerLabels={ownerLabels}
                    mutatingDocId={mutatingDocId}
                    mutatingPeriodKey={mutatingPeriodKey}
                    onSelectDoc={handleSelectDoc}
                    onArchiveDoc={handleArchiveDoc}
                    onRestoreDoc={handleRestoreDoc}
                    onRequestDeleteDoc={handleRequestDeleteDoc}
                    onIgnoreMissingPeriod={handleIgnoreMissingPeriod}
                    onUnignoreMissingPeriod={handleUnignoreMissingPeriod}
                    onOpenUpload={() => setShowUploadModal(true)}
                  />
                )}
              </Box>
            </Box>
          </Stack>
        ) : activeTab === 'rsu' ? (
          <Box component="main">
            <RsuGrantsView
              taxYear={dashboardYear}
              ownerLabels={ownerLabels}
              onDataChanged={bumpDashboard}
            />
          </Box>
        ) : activeTab === 'planner' ? (
          <Box component="main">
            <WithholdingPlannerView
              defaultTargetYear={dashboardYear + 1}
              ownerLabels={ownerLabels}
            />
          </Box>
        ) : (
          <Box component="main">
            <SettingsView
              taxYear={dashboardYear}
              section={settingsSection}
              onSectionChange={handleSettingsSectionChange}
              initialEditAccountId={settingsEditAccountId}
              onConsumedInitialEditAccount={() => setSettingsEditAccountId(null)}
              onNavigateWealthAccount={handleSelectWealthAccount}
              ownerLabels={ownerLabels}
              onConfigChanged={bumpDashboard}
            />
          </Box>
        )}
      </Container>

      {showUploadModal ? (
        <UploadModal
          defaultTaxYear={typeof selectedYear === 'number' ? selectedYear : dashboardYear}
          onClose={() => setShowUploadModal(false)}
          onUploaded={async (uploadedDoc) => {
            await handleUploaded(uploadedDoc);
            bumpDashboard();
          }}
          onUnauthorized={() => handleUnauthorized()}
        />
      ) : null}

      <ProvenanceDrawer
        itemId={inspectItemId}
        revealPii={revealUnmasked}
        onClose={() => setInspectItemId(null)}
        onJumpToPdfPage={handleOpenDocumentAtPage}
        onItemUpdated={() => refreshAfterMutation()}
      />

      <AutoFilingModal
        isOpen={showAutoFilingModal}
        taxPath={nextcloudConfig?.nextcloud_tax_path || '/Taxes'}
        ownerLabels={ownerLabels}
        onClose={() => setShowAutoFilingModal(false)}
        onCompleted={() => refreshAfterMutation()}
      />

      <DuplicatesModal
        isOpen={showDuplicatesModal}
        ownerLabels={ownerLabels}
        onClose={() => setShowDuplicatesModal(false)}
        onResolved={async (result: ResolveDuplicatesResponse) => {
          const count = Array.isArray(result?.processed_document_ids)
            ? result.processed_document_ids.length
            : 0;
          const preserved = result?.preserved_overrides_count ?? 0;
          const verb = result?.action === 'remove' ? 'Removed' : 'Archived';
          setBanner({
            type: 'success',
            text: `${verb} ${count} duplicate document(s).${
              preserved > 0 ? ` Preserved ${preserved} user override(s).` : ''
            }`,
          });
          await refreshAfterMutation();
        }}
        onUnauthorized={() => handleUnauthorized()}
      />

      <DeleteDocumentDialog
        document={deleteTargetDoc}
        deleting={deletingDoc}
        error={deleteError}
        onCancel={() => {
          setDeleteError(null);
          setDeleteTargetDoc(null);
        }}
        onConfirm={handleConfirmDeleteDoc}
      />
    </Box>
  );
}
