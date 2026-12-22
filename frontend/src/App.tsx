import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DocumentDetailResponse,
  DocumentRecord,
  DocumentUploadResponse,
  HouseholdSettingsResponse,
  NextcloudConfigResponse,
  ResolveDuplicatesResponse,
} from '../../shared/types';
import {
  ApiError,
  type AuthenticatedUser,
  clearAuthState,
  type DocumentYearFilter,
  fetchMe,
  fetchNextcloudConfig,
  getDocument,
  getErrorMessage,
  getHouseholdSettings,
  isUnauthorizedError,
  listDocumentDuplicates,
  listDocuments,
  logout,
  type OwnerLabels,
  parseAllDocuments,
  reextractDocument,
  triggerSync,
  updateDocumentTaxYear,
} from './api';
import AutoFilingModal from './components/AutoFilingModal';
import DocumentList from './components/DocumentList';
import DuplicatesModal from './components/DuplicatesModal';
import LoginView from './components/LoginView';
import PdfInspector from './components/PdfInspector';
import ProvenanceDrawer from './components/ProvenanceDrawer';
import RsuGrantsView from './components/RsuGrantsView';
import SettingsView from './components/SettingsView';
import TaxDashboardView from './components/TaxDashboardView';
import UploadModal from './components/UploadModal';
import WithholdingPlannerView from './components/WithholdingPlannerView';
import { buildTaxEngineYearOptions, formatTimestamp } from './formatters';

type AppTab = 'dashboard' | 'documents' | 'rsu' | 'planner' | 'settings';

interface BannerState {
  type: 'error' | 'success' | 'warning' | 'info';
  text: string;
}

const APP_TABS: Array<{ id: AppTab; label: string }> = [
  { id: 'dashboard', label: 'Overview' },
  { id: 'documents', label: 'Documents' },
  { id: 'rsu', label: 'RSU Grants' },
  { id: 'planner', label: 'Withholding Planner' },
  { id: 'settings', label: 'Settings' },
];

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [loginNotice, setLoginNotice] = useState('');
  const [activeTab, setActiveTab] = useState<AppTab>('dashboard');
  const [dashboardYear, setDashboardYear] = useState(2026);
  const [dashboardRefreshToken, setDashboardRefreshToken] = useState(0);

  const [nextcloudConfig, setNextcloudConfig] = useState<NextcloudConfigResponse | null>(null);
  const [householdInfo, setHouseholdInfo] = useState<HouseholdSettingsResponse | null>(null);
  const [checkingConn, setCheckingConn] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [availableYears, setAvailableYears] = useState<number[]>([]);
  const [hasUnassignedYear, setHasUnassignedYear] = useState(false);
  const [selectedYear, setSelectedYear] = useState<DocumentYearFilter>('all');
  const [includeArchived, setIncludeArchived] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [loadingDocs, setLoadingDocs] = useState(false);

  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [docDetail, setDocDetail] = useState<DocumentDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [revealUnmasked, setRevealUnmasked] = useState(false);
  const [reextracting, setReextracting] = useState(false);
  const [updatingYear, setUpdatingYear] = useState(false);

  const [showUploadModal, setShowUploadModal] = useState(false);
  const [showAutoFilingModal, setShowAutoFilingModal] = useState(false);
  const [showDuplicatesModal, setShowDuplicatesModal] = useState(false);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [inspectItemId, setInspectItemId] = useState<number | null>(null);
  const [jumpPageNumber, setJumpPageNumber] = useState<number | null>(null);
  const [parsingAll, setParsingAll] = useState(false);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [banner, setBanner] = useState<BannerState | null>(null);

  const selectedDocIdRef = useRef<string | null>(null);
  const docsReqIdRef = useRef(0);
  const detailReqIdRef = useRef(0);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);

  const applySelectedDocId = useCallback((nextId: string | null) => {
    const normalized = nextId || null;
    if (normalized !== selectedDocIdRef.current) {
      selectedDocIdRef.current = normalized;
      setRevealUnmasked(false);
      setSelectedDocId(normalized);
    }
  }, []);

  const handleUnauthorized = useCallback((notice = 'Session expired. Please sign in again.') => {
    docsReqIdRef.current += 1;
    detailReqIdRef.current += 1;
    selectedDocIdRef.current = null;
    clearAuthState();
    setUser(null);
    setDocuments([]);
    setAvailableYears([]);
    setHasUnassignedYear(false);
    setSelectedYear('all');
    setIncludeArchived(true);
    setSearchQuery('');
    setLoadingDocs(false);
    setLoadingDetail(false);
    setRevealUnmasked(false);
    setSelectedDocId(null);
    setDocDetail(null);
    setNextcloudConfig(null);
    setShowUploadModal(false);
    setShowAutoFilingModal(false);
    setShowDuplicatesModal(false);
    setDuplicateCount(0);
    setInspectItemId(null);
    setJumpPageNumber(null);
    setActionsMenuOpen(false);
    setBanner(null);
    setLoginNotice(notice);
  }, []);

  const syncYearCatalog = useCallback((docs: DocumentRecord[]) => {
    const yearsSet = new Set<number>();
    let unassigned = false;
    for (const doc of docs) {
      if (typeof doc.tax_year === 'number') {
        yearsSet.add(doc.tax_year);
      } else {
        unassigned = true;
      }
    }
    setAvailableYears(Array.from(yearsSet).sort((a, b) => b - a));
    setHasUnassignedYear(unassigned);
  }, []);

  const refreshYearCatalog = useCallback(
    async ({ archived = includeArchived }: { archived?: boolean } = {}) => {
      try {
        const allRes = await listDocuments({ taxYear: 'all', includeArchived: archived });
        const allDocs = Array.isArray(allRes?.documents) ? allRes.documents : [];
        syncYearCatalog(allDocs);
      } catch (err: unknown) {
        if (isUnauthorizedError(err)) {
          handleUnauthorized();
          return;
        }
        setBanner({ type: 'error', text: getErrorMessage(err, 'Failed to refresh tax years.') });
      }
    },
    [handleUnauthorized, includeArchived, syncYearCatalog],
  );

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
      archived = includeArchived,
      selectId = undefined,
    }: {
      year?: DocumentYearFilter;
      archived?: boolean;
      selectId?: string | null;
    } = {}) => {
      const reqId = ++docsReqIdRef.current;
      setLoadingDocs(true);
      try {
        const res = await listDocuments({
          taxYear: year,
          includeArchived: archived,
        });
        if (reqId !== docsReqIdRef.current) {
          return;
        }
        const docs = Array.isArray(res?.documents) ? res.documents : [];
        setDocuments(docs);

        if (year === 'all') {
          syncYearCatalog(docs);
        }

        const currentSelected = selectedDocIdRef.current;
        const firstDocId = docs[0]?.id ?? null;
        const nextId =
          selectId !== undefined
            ? selectId
            : currentSelected && docs.some((d) => d.id === currentSelected)
              ? currentSelected
              : firstDocId;
        applySelectedDocId(nextId);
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
    [applySelectedDocId, handleUnauthorized, includeArchived, selectedYear, syncYearCatalog],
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
      return;
    }
    loadConfig({ check: true });
    loadHousehold();
  }, [user, loadConfig, loadHousehold]);

  useEffect(() => {
    if (!user || activeTab !== 'documents') {
      return;
    }
    loadDuplicateCount();
  }, [user, activeTab, loadDuplicateCount]);

  useEffect(() => {
    if (!user) {
      return;
    }
    loadDocuments({ year: selectedYear, archived: includeArchived });
  }, [user, selectedYear, includeArchived, loadDocuments]);

  useEffect(() => {
    if (!user) {
      return;
    }
    loadDocumentDetail(selectedDocId, revealUnmasked);
  }, [user, selectedDocId, revealUnmasked, loadDocumentDetail]);

  useEffect(() => {
    if (!actionsMenuOpen) {
      return undefined;
    }
    function handleOutsideClick(event: MouseEvent) {
      if (
        actionsMenuRef.current &&
        event.target instanceof Node &&
        !actionsMenuRef.current.contains(event.target)
      ) {
        setActionsMenuOpen(false);
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setActionsMenuOpen(false);
      }
    }
    window.addEventListener('mousedown', handleOutsideClick);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('mousedown', handleOutsideClick);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [actionsMenuOpen]);

  function handleAuthenticated(authenticatedUser: AuthenticatedUser) {
    setLoginNotice('');
    setRevealUnmasked(false);
    setUser(authenticatedUser);
  }

  const bumpDashboard = useCallback(() => {
    setDashboardRefreshToken((prev) => prev + 1);
    loadHousehold();
  }, [loadHousehold]);

  function handleSelectDoc(docId: string | null) {
    setRevealUnmasked(false);
    setJumpPageNumber(null);
    selectedDocIdRef.current = docId || null;
    setSelectedDocId(docId || null);
  }

  function handleOpenDocumentAtPage(docId: string, pageNum: number | null) {
    if (!docId) {
      return;
    }
    setInspectItemId(null);
    setRevealUnmasked(false);
    setJumpPageNumber(pageNum || 1);
    selectedDocIdRef.current = docId;
    setSelectedDocId(docId);
    setActiveTab('documents');
  }

  async function refreshAfterMutation() {
    const prevDocId = selectedDocIdRef.current;
    const tasks: Promise<void>[] = [
      loadDocuments({ year: selectedYear, archived: includeArchived }),
      loadConfig({ check: false }),
      loadDuplicateCount(),
    ];
    if (selectedYear !== 'all') {
      tasks.push(refreshYearCatalog({ archived: includeArchived }));
    }
    await Promise.all(tasks);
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
    const refreshTasks: Promise<void>[] = [
      loadConfig({ check: true }),
      loadDocuments({ year: selectedYear, archived: includeArchived }),
      loadDuplicateCount(),
    ];
    if (selectedYear !== 'all') {
      refreshTasks.push(refreshYearCatalog({ archived: includeArchived }));
    }
    await Promise.all(refreshTasks);
    if (prevDocId && selectedDocIdRef.current === prevDocId) {
      await loadDocumentDetail(prevDocId, revealUnmasked);
    }
    bumpDashboard();
  }

  async function handleReextract(docId: string) {
    setReextracting(true);
    setBanner(null);
    try {
      const res = await reextractDocument(docId);
      const updatedDoc = res?.document;
      if (updatedDoc) {
        setDocuments((prev) => prev.map((d) => (d.id === updatedDoc.id ? updatedDoc : d)));
      }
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
      const allRes = await listDocuments({ taxYear: 'all', includeArchived });
      const allDocs = Array.isArray(allRes?.documents) ? allRes.documents : [];
      syncYearCatalog(allDocs);
      await loadDocuments({ year: selectedYear, archived: includeArchived, selectId: docId });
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

    if (uploadedDoc?.duplicate) {
      setBanner({
        type: 'info',
        text: `Matched existing active PDF "${uploadedDoc.original_filename}" by SHA-256.`,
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
        // Updating selectedYear triggers the document list effect, which fetches
        // all years (updating the year catalog) and keeps uploadedId selected.
        setSelectedYear(targetYear);
      } else {
        if (targetYear !== 'all') {
          const allRes = await listDocuments({ taxYear: 'all', includeArchived });
          syncYearCatalog(Array.isArray(allRes?.documents) ? allRes.documents : []);
        }
        await loadDocuments({
          year: targetYear,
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
      <main className="centered-screen">
        <div className="login-card">
          <p className="login-subtitle">Checking session...</p>
        </div>
      </main>
    );
  }

  if (!user) {
    return <LoginView initialNotice={loginNotice} onAuthenticated={handleAuthenticated} />;
  }

  const conn = nextcloudConfig?.connection || null;
  const connBadgeClass = checkingConn
    ? 'conn-badge'
    : conn?.reachable
      ? 'conn-badge conn-badge-ok'
      : conn
        ? 'conn-badge conn-badge-err'
        : 'conn-badge';
  const connLabel = checkingConn
    ? 'Nextcloud: Checking...'
    : conn?.reachable
      ? 'Nextcloud: Connected'
      : conn
        ? 'Nextcloud: Unreachable'
        : 'Nextcloud: Unknown';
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

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="topbar-brand">
            <div className="brand-mark" aria-hidden="true">
              w2
            </div>
            <div>
              <h1 className="topbar-title">w2fu</h1>
              <div className="topbar-subtitle">{topbarStatesLabel}</div>
            </div>
          </div>

          <select
            className="select-input topbar-year-select"
            aria-label="Global tax year"
            value={dashboardYear}
            onChange={(e) => setDashboardYear(Number(e.target.value))}
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={connBadgeClass}
            onClick={() => loadConfig({ check: true })}
            disabled={checkingConn}
            title={
              conn?.error || `Click to check ${nextcloudConfig?.nextcloud_tax_path || '/Taxes'}`
            }
          >
            <span className="conn-dot" aria-hidden="true" />
            <span>{connLabel}</span>
          </button>
        </div>

        <div className="topbar-actions">
          {revealUnmasked ? (
            <button
              type="button"
              className="btn btn-sm pii-warning-btn"
              onClick={() => setRevealUnmasked(false)}
              title="Click to re-mask SSNs and account numbers"
            >
              PII Unmasked · Mask
            </button>
          ) : null}

          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setActionsMenuOpen(false);
              setShowUploadModal(true);
            }}
          >
            Upload PDF
          </button>

          <div className="menu-anchor" ref={actionsMenuRef}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-expanded={actionsMenuOpen}
              aria-haspopup="menu"
              onClick={() => setActionsMenuOpen((prev) => !prev)}
            >
              Actions ▾
            </button>
            {actionsMenuOpen ? (
              <div className="actions-popover" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    handleSyncNow();
                  }}
                  disabled={syncing}
                >
                  {syncing ? 'Syncing Nextcloud...' : 'Sync Nextcloud Now'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    handleParseAll();
                  }}
                  disabled={parsingAll}
                >
                  {parsingAll ? 'Parsing Docs...' : `Parse ${dashboardYear} Docs`}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    setShowAutoFilingModal(true);
                  }}
                >
                  Auto-File Nextcloud
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    setShowDuplicatesModal(true);
                  }}
                >
                  Review Duplicates{duplicateCount > 0 ? ` (${duplicateCount})` : ''}
                </button>
                <div className="pop-divider" />
                <div className="pop-user-row">Signed in as {user.username}</div>
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    handleLogout();
                  }}
                >
                  Sign Out
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <nav className="nav-tabs" aria-label="Primary sections">
        {APP_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`nav-tab ${activeTab === tab.id ? 'nav-tab-active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {banner ? (
        <div className="banner-strip">
          <div className={`alert alert-${banner.type}`} role="status">
            <span>{banner.text}</span>
            <button
              type="button"
              className="alert-close"
              onClick={() => setBanner(null)}
              aria-label="Dismiss notification"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {activeTab === 'dashboard' ? (
        <main className="view-container">
          <TaxDashboardView
            taxYear={dashboardYear}
            onInspectItem={(itemId) => setInspectItemId(itemId)}
            onOpenDocument={handleOpenDocumentAtPage}
            refreshToken={dashboardRefreshToken}
          />
        </main>
      ) : activeTab === 'documents' ? (
        <div className="documents-shell">
          <section
            className="panel documents-sync-bar"
            aria-label="Nextcloud sync status and actions"
          >
            <div className="documents-sync-meta">
              <span className={connBadgeClass}>
                <span className="conn-dot" aria-hidden="true" />
                <span>{connLabel}</span>
              </span>
              <span className="sync-meta-line">
                Path:{' '}
                <span className="mono-value">
                  {nextcloudConfig?.nextcloud_tax_path || '/Taxes'}
                </span>
              </span>
              <span className="sync-meta-line">
                Last sync:{' '}
                {nextcloudConfig?.latest_sync_run
                  ? `${formatTimestamp(
                      nextcloudConfig.latest_sync_run.finished_at ||
                        nextcloudConfig.latest_sync_run.started_at,
                    )} (${nextcloudConfig.latest_sync_run.trigger})`
                  : 'Never'}
              </span>
              {nextcloudConfig?.latest_sync_run?.status &&
              nextcloudConfig.latest_sync_run.status !== 'success' ? (
                <span
                  className={`badge ${
                    nextcloudConfig.latest_sync_run.status === 'error' ? 'badge-error' : ''
                  }`}
                >
                  Last run: {nextcloudConfig.latest_sync_run.status}
                </span>
              ) : null}
              {nextcloudConfig?.latest_sync_run?.stats_json ? (
                <div className="sync-stats-row">
                  <span className="mini-stat">
                    Found: {nextcloudConfig.latest_sync_run.stats_json.discovered ?? 0}
                  </span>
                  <span className="mini-stat">
                    Added: {nextcloudConfig.latest_sync_run.stats_json.added ?? 0}
                  </span>
                  <span className="mini-stat">
                    Updated: {nextcloudConfig.latest_sync_run.stats_json.updated ?? 0}
                  </span>
                  {(nextcloudConfig.latest_sync_run.stats_json.archived ?? 0) > 0 ? (
                    <span className="mini-stat">
                      Archived: {nextcloudConfig.latest_sync_run.stats_json.archived}
                    </span>
                  ) : null}
                  {(nextcloudConfig.latest_sync_run.stats_json.errors ?? 0) > 0 ? (
                    <span className="mini-stat badge-error">
                      Errors: {nextcloudConfig.latest_sync_run.stats_json.errors}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="toolbar-group">
              <button
                type="button"
                className="btn btn-secondary btn-sm ui small button"
                data-testid="review-duplicates-btn"
                onClick={() => setShowDuplicatesModal(true)}
              >
                <span>Review Duplicates</span>
                {duplicateCount > 0 ? (
                  <span
                    className="ui circular mini orange label dup-count-label"
                    data-testid="duplicates-count-badge"
                  >
                    {duplicateCount}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleSyncNow}
                disabled={syncing}
              >
                {syncing ? 'Syncing...' : 'Sync Now'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowAutoFilingModal(true)}
              >
                Auto-File
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setShowUploadModal(true)}
              >
                Upload PDF
              </button>
            </div>
          </section>

          {nextcloudConfig?.latest_sync_run?.error_message ? (
            <div className="alert alert-error" role="status">
              <span>Last sync error: {nextcloudConfig.latest_sync_run.error_message}</span>
            </div>
          ) : null}

          <main className="workspace documents-workspace">
            <DocumentList
              documents={documents}
              availableYears={availableYears}
              hasUnassignedYear={hasUnassignedYear}
              selectedYear={selectedYear}
              onSelectYear={setSelectedYear}
              includeArchived={includeArchived}
              onToggleIncludeArchived={setIncludeArchived}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              selectedDocId={selectedDocId}
              onSelectDoc={handleSelectDoc}
              ownerLabels={ownerLabels}
              loading={loadingDocs}
            />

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
              onParsed={refreshAfterMutation}
              onInspectItem={(itemId) => setInspectItemId(itemId)}
            />
          </main>
        </div>
      ) : activeTab === 'rsu' ? (
        <main className="view-container">
          <RsuGrantsView
            taxYear={dashboardYear}
            ownerLabels={ownerLabels}
            onDataChanged={bumpDashboard}
          />
        </main>
      ) : activeTab === 'planner' ? (
        <main className="view-container">
          <WithholdingPlannerView defaultTargetYear={dashboardYear + 1} ownerLabels={ownerLabels} />
        </main>
      ) : (
        <main className="view-container">
          <SettingsView
            taxYear={dashboardYear}
            ownerLabels={ownerLabels}
            onConfigChanged={bumpDashboard}
          />
        </main>
      )}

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
        onItemUpdated={refreshAfterMutation}
      />

      <AutoFilingModal
        isOpen={showAutoFilingModal}
        taxPath={nextcloudConfig?.nextcloud_tax_path || '/Taxes'}
        ownerLabels={ownerLabels}
        onClose={() => setShowAutoFilingModal(false)}
        onCompleted={refreshAfterMutation}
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
            text:
              `${verb} ${count} duplicate document(s).` +
              (preserved > 0 ? ` Preserved ${preserved} user override(s).` : ''),
          });
          await refreshAfterMutation();
        }}
        onUnauthorized={() => handleUnauthorized()}
      />
    </div>
  );
}
