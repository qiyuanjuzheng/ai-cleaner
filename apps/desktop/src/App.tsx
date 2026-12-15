import { AlertTriangle, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppExtensions, AppSelection } from './appExtensions';
import { AppDetailViews } from './components/AppDetailViews';
import { AppModals } from './components/AppModals';
import { AuroraBackdrop } from './components/AuroraBackdrop';
import { BottomActionBar } from './components/BottomActionBar';
import { resolveCelebration } from './components/CelebrationBurst';
import { SafeCleanModeSwitch } from './components/SafeCleanModeSwitch';
import { Sidebar } from './components/Sidebar';
import { Toolbar } from './components/Toolbar';
import { ToastProvider, useToast } from './components/ToastNotice';
import { AUTO_UPDATE_CHECK_DELAY_MS, useAppUpdater } from './hooks/useAppUpdater';
import { useDevCachesManager } from './hooks/useDevCachesManager';
import { useMenuAndShortcuts } from './hooks/useMenuAndShortcuts';
import { usePersistedStores } from './hooks/usePersistedStores';
import { usePluginsManager } from './hooks/usePluginsManager';
import { useRepoRoots } from './hooks/useRepoRoots';
import { useScanItemPagination } from './hooks/useScanItemPagination';
import { useScanOrchestration } from './hooks/useScanOrchestration';
import { EMPTY_SELECTION, useSelectionAndCleanup } from './hooks/useSelectionAndCleanup';
import { DEFAULT_LANGUAGE_PREFERENCE, LocaleProvider, useI18n } from './i18n';
import type { BootThemeResult } from './lib/bootTheme';
import type { CheckupDomainId } from './lib/checkupSummary';
import { formatTimeShort } from './lib/format';
import { accentColorForToken, clientAccentById, EXCLUDED_ACCENT_FILL } from './lib/theme';
import {
  SYSTEM_DARK_QUERY,
  ThemeProvider,
  useThemeController,
  type SavedThemeSettings,
} from './lib/themeController';
import { DEFAULT_THEME_ID, type ThemeState } from './lib/themeState';
import { themeDefinitionForKey, themeOptionLabel, type ThemeChoice } from './lib/themes';
import { useInventory } from './lib/useInventory';
import { useWindowVisibility } from './lib/useWindowVisibility';
import { CoreClient, CoreRpcError, ScanNotFoundError } from './rpc/client';
import type {
  CleanableItemDTO,
  ClientSummaryDTO,
  InstalledPluginDTO,
  LanguagePreference,
  PlatformKind,
  ProjectSpaceSummaryDTO,
  ReportSummaryDTO,
  SelectionSummaryDTO,
} from './rpc/types';

export { AUTO_UPDATE_CHECK_DELAY_MS };

const OVERVIEW_SELECTION = { kind: 'allClients' } as const;

interface AppProps {
  client?: CoreClient;
  extensions?: AppExtensions;
  /**
   * `main.tsx` 中 `bootTheme` 的结果：首帧的平台与外观以它为准。`initialState` 与 `lateSettings`
   * 交给 ThemeProvider，首次渲染不会覆盖已应用的主题。
   */
  boot?: BootThemeResult;
}

function readSystemDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(SYSTEM_DARK_QUERY).matches
    : false;
}

/** 矩形中心（视口坐标），作为主题过渡的原点。 */
function rectCenter(rect: DOMRect): { x: number; y: number } {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

export function App({ client, boot, extensions }: AppProps) {
  const core = useMemo(() => client ?? new CoreClient(), [client]);

  // ThemeProvider 只在挂载时读取这两项。
  const [initialThemeState] = useState<ThemeState>(
    () => boot?.initialState ?? { themeId: DEFAULT_THEME_ID, appearanceMode: 'system', systemDark: readSystemDark() }
  );
  // 未经 `bootTheme` 启动（如直接渲染 App 的测试）时，握手后读取一次已保存设置，
  // 由 ThemeProvider 与 LocaleProvider 以来源 `boot` 应用，不回写。
  // 同一次读取也提供 `seasonalPromptYear`，供季节邀请状态机使用（需求 7.1）。
  const [bootSettings] = useState<{
    lateSettings: Promise<SavedThemeSettings | null>;
    lateLanguage: Promise<LanguagePreference | null>;
    seasonalPromptYear: Promise<number | null | undefined>;
  }>(() => {
    if (boot) {
      return {
        lateSettings: boot.lateSettings,
        lateLanguage: boot.lateLanguage,
        seasonalPromptYear: boot.seasonalPromptYear,
      };
    }
    const read = core
      .handshake()
      .then(() => core.getSettings())
      .then(
        (dto) => dto,
        () => null
      );
    return {
      lateSettings: read.then((dto) => (dto ? { themeId: dto.themeId, appearanceMode: dto.appearanceMode } : null)),
      lateLanguage: read.then((dto) => (dto ? dto.language : null)),
      seasonalPromptYear: read.then((dto) => (dto ? dto.seasonalPromptYear : undefined)),
    };
  });

  return (
    <LocaleProvider
      core={core}
      initialPreference={boot?.initialLanguage ?? DEFAULT_LANGUAGE_PREFERENCE}
      lateLanguage={bootSettings.lateLanguage}
    >
      <ThemeProvider
        core={core}
        initialState={initialThemeState}
        lateSettings={bootSettings.lateSettings}
        seasonalPromptYear={bootSettings.seasonalPromptYear}
      >
        <ToastProvider>
          <AppContent core={core} initialPlatform={boot?.platform ?? null} extensions={extensions} />
        </ToastProvider>
      </ThemeProvider>
    </LocaleProvider>
  );
}

interface AppContentProps {
  core: CoreClient;
  initialPlatform: PlatformKind | null;
  extensions?: AppExtensions;
}

function AppContent({ core, initialPlatform, extensions }: AppContentProps) {
  const { locale, t, localizeItem, localizeError } = useI18n();
  const theme = useThemeController();
  const toast = useToast();
  // 窗口隐藏时在根元素设置 data-window-hidden，暂停循环与装饰动画（需求 6.14、9.16）。
  useWindowVisibility();
  const { selectTheme, setInvitationBusy } = theme;
  const effectiveTheme = theme.resolved.scheme;
  const themeChoice = theme.choice;

  const [platform, setPlatform] = useState<PlatformKind>(() => initialPlatform ?? 'macos');
  const [appVersion, setAppVersion] = useState<string | undefined>(undefined);
  const [selection, setSidebarSelection] = useState<AppSelection>(OVERVIEW_SELECTION);
  const extensionPage = selection.kind === 'extension'
    ? extensions?.pages?.find((page) => page.id === selection.pageId)
    : undefined;
  const sidebarSelection: AppSelection = selection.kind === 'extension' && !extensionPage
    ? OVERVIEW_SELECTION
    : selection;
  const ExtensionPage = extensionPage?.Component;
  const ExtensionToolbarAction = extensions?.ToolbarAction;
  const updatesEnabled = extensions?.updatesEnabled ?? true;
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Core scan & cross-hook shared state
  const [scanId, setScanId] = useState<string | null>(null);
  const scanIdRef = useRef<string | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [isCleaning, setIsCleaning] = useState(false);
  const [reportRevision, setReportRevision] = useState(0);
  const [reportSummary, setReportSummary] = useState<ReportSummaryDTO | null>(null);
  const [clients, setClients] = useState<ClientSummaryDTO[]>([]);
  const [overviewMode, setOverviewMode] = useState<'safe' | 'details'>('safe');
  const [selectionSummary, setSelectionSummary] = useState<SelectionSummaryDTO>(EMPTY_SELECTION);

  const projectSpacesCacheRef = useRef<{
    scanKey: string;
    projects: ProjectSpaceSummaryDTO[];
    filter: string;
    search: string;
  } | null>(null);
  const worktreesCacheRef = useRef<{
    scanKey: string;
    selectionRevision: number;
    items: CleanableItemDTO[];
  } | null>(null);

  const [inspectedItem, setInspectedItem] = useState<CleanableItemDTO | null>(null);
  const [uninstallTargetClient, setUninstallTargetClient] = useState<ClientSummaryDTO | null>(null);
  const resetSubHooksRef = useRef<() => void>(() => {});

  // 扫描或清理进行中时推迟季节邀请（需求 7.10）。
  useEffect(() => {
    setInvitationBusy(isScanning || isCleaning);
  }, [isCleaning, isScanning, setInvitationBusy]);

  useEffect(() => {
    document.documentElement.dataset.platform = platform;
  }, [platform]);

  useEffect(() => {
    let cancelled = false;
    core.transport
      .getAppVersion?.()
      .then((version) => {
        if (!cancelled && typeof version === 'string' && version.trim().length > 0) {
          setAppVersion(version.trim());
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [core]);

  const showToast = useCallback(
    (message: string, durationMs = 2200) => {
      toast.info(message, durationMs);
    },
    [toast],
  );

  const clearScanResults = useCallback(() => {
    scanIdRef.current = null;
    projectSpacesCacheRef.current = null;
    worktreesCacheRef.current = null;
    setScanId(null);
    setReportSummary(null);
    setClients([]);
    setInspectedItem(null);
    resetSubHooksRef.current();
  }, []);

  const handleCoreError = useCallback((err: unknown) => {
    if (err instanceof ScanNotFoundError) {
      if (scanIdRef.current !== err.scanId) return;
      clearScanResults();
      setSidebarSelection((current) =>
        current.kind === 'client' ? { kind: 'allClients' } : current
      );
      setErrorBanner(t('app.scanExpired'));
      return;
    }
    if (err instanceof CoreRpcError) {
      if (err.code === -32000 || err.errorName === 'PROTOCOL_VERSION_MISMATCH') {
        setErrorBanner(t('app.protocolMismatch'));
        return;
      }
      if (err.code === -32021 || err.errorName === 'STORAGE_CORRUPT') {
        setErrorBanner(t('app.storageCorrupt', { detail: err.reason ?? err.message }));
        return;
      }
      setErrorBanner(localizeError(err));
      return;
    }
    const hasStructuredCode = typeof err === 'object' && err !== null && 'code' in err;
    setErrorBanner(err instanceof Error || hasStructuredCode ? localizeError(err) : t('app.operationFailed'));
  }, [clearScanResults, localizeError, t]);

  const refreshReportSnapshot = useCallback(
    async (targetScanId: string) => {
      const [summary, clientList] = await Promise.all([
        core.getReportSummary(targetScanId),
        core.listClients(targetScanId),
      ]);
      if (scanIdRef.current !== targetScanId) return;
      setReportSummary(summary);
      setClients(clientList.clients);
    },
    [core],
  );

  const persisted = usePersistedStores({
    core,
    scanId,
    scanIdRef,
    sidebarSelection,
    setReportRevision,
    setSelectionSummary,
    refreshReportSnapshot,
    showToast,
    localizeItem,
    t,
    onError: handleCoreError,
  });

  const {
    repoRoots,
    repoRootStatuses,
    refreshRepoRoots,
    handleAddRepoRoot: addRepoRootRecord,
    handleRemoveRepoRoot: removeRepoRootRecord,
  } = useRepoRoots({ core, onError: handleCoreError });

  const clearSidebarIfPluginInactive = useCallback(
    (nextPlugins: InstalledPluginDTO[], removedOrDisabledId?: string) => {
      const inactiveIds = new Set(
        nextPlugins.filter((plugin) => !plugin.enabled || plugin.status !== 'active').map((plugin) => plugin.id)
      );
      setSidebarSelection((current) => {
        if (current.kind !== 'client') return current;
        if (removedOrDisabledId && current.clientId === removedOrDisabledId) {
          return { kind: 'allClients' };
        }
        if (inactiveIds.has(current.clientId)) {
          return { kind: 'allClients' };
        }
        return current;
      });
    },
    [],
  );

  const inventory = useInventory(core, handleCoreError);

  const pluginsManager = usePluginsManager({
    core,
    onError: handleCoreError,
    onPluginInactive: clearSidebarIfPluginInactive,
    onInvalidateInventory: inventory.invalidateInventory,
  });

  const devCaches = useDevCachesManager({
    core,
    onError: handleCoreError,
    refreshHistory: persisted.refreshHistory,
    refreshDiskCapacity: persisted.refreshDiskCapacity,
    refreshRepoRoots,
  });

  const updater = useAppUpdater({
    updatesEnabled,
    isBusy: isScanning || isCleaning,
    setErrorBanner,
    showToast,
  });

  const isListPage = sidebarSelection.kind === 'allClients' || sidebarSelection.kind === 'client';
  const hasSafeBuckets = Array.isArray(reportSummary?.safeBuckets);
  const showSafeOverview =
    sidebarSelection.kind === 'allClients' &&
    reportSummary !== null &&
    overviewMode === 'safe' &&
    hasSafeBuckets;

  const pagination = useScanItemPagination({
    core,
    scanId,
    reportSummary,
    reportRevision,
    selectionRevision: selectionSummary.selectionRevision,
    sidebarSelection,
    isListPage,
    showSafeOverview,
    locale,
    t,
    onError: handleCoreError,
  });

  const cleanup = useSelectionAndCleanup({
    core,
    scanId,
    scanIdRef,
    isScanning,
    isCleaning,
    setIsCleaning,
    isUpdating: updater.isUpdating,
    selectionSummary,
    setSelectionSummary,
    currentScope: pagination.currentScope,
    effectiveFilter: pagination.effectiveFilter,
    pageRequestRef: pagination.pageRequestRef,
    patchItemToggleIfCurrent: pagination.patchItemToggleIfCurrent,
    setOverviewMode,
    setSearchInput: pagination.setSearchInput,
    setFilter: pagination.setFilter,
    setReportRevision,
    refreshReportSnapshot,
    refreshHistory: persisted.refreshHistory,
    refreshDiskCapacity: persisted.refreshDiskCapacity,
    onError: handleCoreError,
    t,
  });

  resetSubHooksRef.current = () => {
    pagination.resetPagination();
    cleanup.resetSelectionAndCleanup();
  };

  const { scanProgress, handleStartScan, handleCancelScan } = useScanOrchestration({
    core,
    scanIdRef,
    isScanning,
    setIsScanning,
    isCleaning,
    isUpdating: updater.isUpdating,
    sidebarSelectionKind: sidebarSelection.kind,
    setSidebarSelection,
    setPlatform,
    setErrorBanner,
    setScanId,
    setReportSummary,
    setReportRevision,
    setClients,
    clearScanResults,
    applyCompletedScanSummary: cleanup.applyCompletedScanSummary,
    refreshHistory: persisted.refreshHistory,
    refreshExcluded: persisted.refreshExcluded,
    refreshRepoRoots,
    refreshDiskCapacity: persisted.refreshDiskCapacity,
    refreshPlugins: pluginsManager.refreshPlugins,
    loadDevCaches: devCaches.loadDevCaches,
    refreshInventory: inventory.refreshInventory,
    onError: handleCoreError,
  });

  const { toolbarRefreshAction } = useMenuAndShortcuts({
    core,
    sidebarSelection,
    setSidebarSelection,
    reportSummary,
    isListPage,
    showSafeOverview,
    isScanning,
    isCleaning,
    isUpdating: updater.isUpdating,
    loadingDevCache: devCaches.loadingDevCache,
    loadingInventory: inventory.isLoading,
    loadingPlugins: pluginsManager.loadingPlugins,
    platform,
    t,
    onStartScan: handleStartScan,
    loadDevCaches: devCaches.loadDevCaches,
    refreshInventory: inventory.refreshInventory,
    onReloadPlugins: pluginsManager.handleReloadPlugins,
    handleCheckUpdates: updater.handleCheckUpdates,
    onApplySelectionOp: cleanup.handleApplySelectionOp,
  });

  // 持久化与失败处理由 ThemeController 负责（需求 3.6、3.13）。
  // ThemePanel：以被点击卡片的中心为过渡原点，面板由 Toolbar 随即关闭。
  const handleSelectThemeFromPanel = useCallback(
    (choice: ThemeChoice, originRect: DOMRect) => {
      selectTheme(choice, { source: 'panel', origin: rectCenter(originRect) });
    },
    [selectTheme],
  );

  const handleAddRepoRoot = useCallback(
    async (path: string) => {
      await addRepoRootRecord(path);
      if (!isScanning && !isCleaning) {
        void handleStartScan();
      }
    },
    [addRepoRootRecord, handleStartScan, isCleaning, isScanning],
  );

  const handleRemoveRepoRoot = useCallback(
    async (id: string) => {
      await removeRepoRootRecord(id);
      if (scanIdRef.current && !isScanning && !isCleaning) {
        void handleStartScan();
      }
    },
    [handleStartScan, isCleaning, isScanning, removeRepoRootRecord],
  );

  const handleInspectFullTitle = useCallback(
    async (item: CleanableItemDTO) => {
      setInspectedItem(item);
      if (!scanId) return;
      try {
        const res = await core.getItems(scanId, [item.id]);
        if (scanIdRef.current === scanId && res.items[0]) {
          setInspectedItem(res.items[0]);
        }
      } catch (err) {
        if (err instanceof ScanNotFoundError) handleCoreError(err);
      }
    },
    [core, handleCoreError, scanId],
  );

  const handleRevealItem = useCallback(
    (item: CleanableItemDTO) => {
      if (!scanId) return;
      void core.revealScanItem(scanId, item.id).catch(handleCoreError);
    },
    [core, handleCoreError, scanId],
  );

  // AICL-69：项目分组头部不再展示工作区路径，文件夹图标点击后用核心 DTO 携带的路径打开目录。
  const handleRevealWorkspace = useCallback(
    (workspacePath: string) => {
      void core.revealWorkspacePath(workspacePath).catch(handleCoreError);
    },
    [core, handleCoreError],
  );

  const handleCopyText = useCallback(
    (text: string) => {
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(() => showToast(t('app.copiedToast')));
      }
    },
    [showToast, t],
  );

  const activeClient = useMemo(() => {
    if (sidebarSelection.kind === 'client') {
      return clients.find((c) => c.id === sidebarSelection.clientId) ?? null;
    }
    return null;
  }, [clients, sidebarSelection]);

  const scopeStats = useMemo(() => {
    if (activeClient) {
      const recGroup = pagination.scopeUnfilteredGroups?.find((g) => g.recommendation === 'recommended');
      const revGroup = pagination.scopeUnfilteredGroups?.find((g) => g.recommendation === 'reviewSuggested');
      const protGroup = pagination.scopeUnfilteredGroups?.find((g) => g.recommendation === 'notRecommended');
      return {
        recommendedBytes: activeClient.recommendedSizeBytes,
        recommendedCount: recGroup?.itemCount ?? (activeClient.recommendedSizeBytes > 0 ? 1 : 0),
        reviewBytes: activeClient.reviewSuggestedSizeBytes,
        reviewCount: revGroup?.itemCount ?? (activeClient.reviewSuggestedSizeBytes > 0 ? 1 : 0),
        protectedBytes: activeClient.protectedSizeBytes,
        protectedCount: protGroup?.itemCount ?? (activeClient.protectedSizeBytes > 0 ? 1 : 0),
      };
    }
    return {
      recommendedBytes: reportSummary?.recommendedSizeBytes ?? 0,
      recommendedCount: reportSummary?.totalRecommendedCount ?? 0,
      reviewBytes: reportSummary?.reviewSuggestedSizeBytes ?? 0,
      reviewCount: reportSummary?.totalReviewSuggestedCount ?? 0,
      protectedBytes: reportSummary?.protectedSizeBytes ?? 0,
      protectedCount: reportSummary?.totalProtectedItemCount ?? 0,
    };
  }, [activeClient, pagination.scopeUnfilteredGroups, reportSummary]);

  const historicalFreedBytes = useMemo(
    () => persisted.historyRecords.reduce((sum, r) => sum + Math.max(0, r.freedBytes), 0),
    [persisted.historyRecords],
  );

  const activeAccent = useMemo(() => {
    if (sidebarSelection.kind === 'projectSpace' || sidebarSelection.kind === 'worktrees') return 'var(--cat-sessions)';
    if (sidebarSelection.kind === 'inventory') return 'var(--chart-4)';
    if (sidebarSelection.kind === 'devCache') return 'var(--chart-1)';
    if (sidebarSelection.kind === 'excluded') return EXCLUDED_ACCENT_FILL;
    if (sidebarSelection.kind === 'history') return 'var(--chart-2)';
    if (sidebarSelection.kind === 'plugins') return 'var(--chart-3)';
    if (activeClient) return clientAccentById(activeClient.id) || accentColorForToken(activeClient.accentToken);
    return 'var(--fill-recommended)';
  }, [activeClient, sidebarSelection.kind]);

  // 侧边栏视图标识（需求 9.4）：只随侧边栏选择变化，不随筛选/排序变化，
  // 详情视图容器以它为 key 重新挂载以播放进入动画。
  const viewKey = `${sidebarSelection.kind}:${extensionPage?.id ?? ('clientId' in sidebarSelection ? sidebarSelection.clientId : '')}`;
  const viewportKey = `${sidebarSelection.kind}-${'clientId' in sidebarSelection ? sidebarSelection.clientId : ''}-${pagination.filter.category ?? ''}-${pagination.filter.recommendation ?? ''}-${pagination.filter.age ?? ''}-${pagination.filter.search ?? ''}-${pagination.sortOrder}-${pagination.activeGroupBy}`;

  const inventoryClientDisplayNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const client of pluginsManager.builtInClients) {
      map[client.id] = client.name;
    }
    for (const plugin of pluginsManager.plugins) {
      if (plugin.kind === 'client' && plugin.name) {
        map[plugin.id] = plugin.name;
      }
    }
    return map;
  }, [pluginsManager.builtInClients, pluginsManager.plugins]);

  const projectSpaceClientDisplayNames = useMemo(() => {
    const map: Record<string, string> = { ...inventoryClientDisplayNames };
    for (const c of clients) {
      map[c.id] = c.name;
    }
    return map;
  }, [clients, inventoryClientDisplayNames]);

  const overviewModeSwitch =
    sidebarSelection.kind === 'allClients' && hasSafeBuckets ? (
      <SafeCleanModeSwitch mode="details" onChangeMode={setOverviewMode} />
    ) : undefined;

  const showBottomActionBar =
    (isListPage && (!showSafeOverview || cleanup.lastCleanupResult !== null))
    || sidebarSelection.kind === 'projectSpace'
    || sidebarSelection.kind === 'worktrees';

  const ThemeDecoration = themeDefinitionForKey(theme.resolved.key)?.decoration;

  const { setFilter, setSearchInput } = pagination;
  const { refreshExcluded, refreshHistory } = persisted;
  const { loadInventory, refreshInventory } = inventory;
  const { loadDevCaches } = devCaches;
  const { refreshPlugins, handleRefreshRegistry } = pluginsManager;

  const handleSelectSidebar = useCallback(
    (next: AppSelection) => {
      const scopeChanged =
        sidebarSelection.kind !== next.kind ||
        (sidebarSelection.kind === 'client' &&
          next.kind === 'client' &&
          sidebarSelection.clientId !== next.clientId);
      if (scopeChanged && (next.kind === 'client' || next.kind === 'allClients')) {
        setFilter({ age: 'all' });
        setSearchInput('');
      }
      setSidebarSelection(next);
      if (next.kind === 'worktrees' || next.kind === 'devCache') void refreshRepoRoots(true);
      if (next.kind === 'excluded') void refreshExcluded();
      if (next.kind === 'history') void refreshHistory();
      if (next.kind === 'inventory') loadInventory();
      if (next.kind === 'devCache') void loadDevCaches(false);
      if (next.kind === 'plugins') {
        void refreshPlugins();
        void handleRefreshRegistry(false);
      }
    },
    [
      handleRefreshRegistry,
      loadDevCaches,
      loadInventory,
      refreshExcluded,
      refreshHistory,
      refreshPlugins,
      refreshRepoRoots,
      setFilter,
      setSearchInput,
      sidebarSelection,
    ],
  );

  const handleOpenCheckupDomain = useCallback(
    (domain: CheckupDomainId) => {
      if (domain === 'devCache') {
        setSidebarSelection({ kind: 'devCache' });
        void refreshRepoRoots(true);
        void loadDevCaches(false);
      } else if (domain === 'inventory') {
        setSidebarSelection({ kind: 'inventory' });
        loadInventory();
      } else {
        setSidebarSelection({ kind: 'projectSpace' });
      }
    },
    [loadDevCaches, loadInventory, refreshRepoRoots],
  );

  const handleRetryCheckupDomain = useCallback(
    (domain: CheckupDomainId) => {
      if (domain === 'devCache') void loadDevCaches(true);
      else if (domain === 'inventory') void refreshInventory({ silent: true });
      else void handleStartScan();
    },
    [handleStartScan, loadDevCaches, refreshInventory],
  );

  return (
    <div className="app-shell">
      {ThemeDecoration ? <ThemeDecoration key={theme.resolved.key} /> : null}
      <Sidebar
        extensionPages={extensions?.pages}
        selection={sidebarSelection}
        onSelect={handleSelectSidebar}
        isScanning={isScanning}
        loadingDevCache={devCaches.loadingDevCache}
        loadingInventory={inventory.isLoading}
        reportSummary={reportSummary}
        clients={clients}
        historicalFreedBytes={historicalFreedBytes}
        excludedCount={persisted.excludedRecords.length}
        inventoryCount={inventory.totalCount}
        devCacheTotalBytes={devCaches.devCacheSnapshot?.totalBytes ?? 0}
        pluginCount={pluginsManager.plugins.length}
        diskCapacity={persisted.diskCapacity}
        diskUnavailable={persisted.diskUnavailable}
        lastScanTime={formatTimeShort(reportSummary?.scannedAt, locale)}
        platform={platform}
        appVersion={appVersion}
        effectiveTheme={effectiveTheme}
        onCheckUpdates={updatesEnabled ? () => void updater.handleCheckUpdates() : undefined}
        isCheckingUpdates={updater.isUpdating || updater.isInstallingUpdate}
        checkUpdatesDisabled={isScanning || isCleaning || updater.isUpdating || updater.isInstallingUpdate}
      />

      <main className="detail-pane">
        <AuroraBackdrop accent={activeAccent} />

        <div className="detail-content">
          <Toolbar
            themeChoice={themeChoice}
            themeLabel={themeOptionLabel(themeChoice, undefined, locale)}
            effectiveScheme={effectiveTheme}
            onSelectTheme={handleSelectThemeFromPanel}
            refreshAction={toolbarRefreshAction}
            extensionAction={ExtensionToolbarAction && <ExtensionToolbarAction core={core} platform={platform} />}
          />

          {errorBanner && (
            <div className="error-banner" role="alert" data-testid="error-banner">
              <AlertTriangle size={15} style={{ color: 'var(--fill-review)', flexShrink: 0 }} />
              <span style={{ flex: 1 }}>{errorBanner}</span>
              <button
                type="button"
                className="row-action-btn"
                onClick={() => setErrorBanner(null)}
                aria-label={t('app.dismissErrorAria')}
              >
                <X size={13} />
              </button>
            </div>
          )}

          <AppDetailViews
            core={core}
            t={t}
            viewKey={viewKey}
            viewportKey={viewportKey}
            sidebarSelection={sidebarSelection}
            onSelectSidebar={setSidebarSelection}
            ExtensionPage={ExtensionPage}
            platform={platform}
            effectiveTheme={effectiveTheme}
            themeKey={theme.resolved.key}
            onCopyPath={handleCopyText}
            onNotify={(message) => showToast(message, 4500)}
            onCoreError={handleCoreError}
            scan={{
              scanId,
              reportRevision,
              selectionRevision: selectionSummary.selectionRevision,
              reportSummary,
              clients,
              activeClient,
              scopeStats,
              showSafeOverview,
              overviewModeSwitch,
              enabledSafeCategories: cleanup.enabledSafeCategories,
              isScanning,
              isCleaning,
              scanProgress,
              filter: pagination.filter,
              searchInput: pagination.searchInput,
              sortOrder: pagination.sortOrder,
              groupsSessionsByProject: pagination.groupsSessionsByProject,
              groups: pagination.groups,
              projectGroups: pagination.projectGroups,
              totalItems: pagination.totalItems,
              pageItems: pagination.pageItems,
              onSwitchToDetails: () => setOverviewMode('details'),
              onToggleSafeCategory: cleanup.handleToggleSafeCategory,
              onStartSafeClean: () => void cleanup.handleStartSafeClean(),
              onInspectBucket: cleanup.handleInspectBucket,
              onInspectReviewSuggested: cleanup.handleInspectReviewSuggested,
              onStartScan: () => void handleStartScan(),
              onCancelScan: () => void handleCancelScan(),
              onOpenCheckupDomain: handleOpenCheckupDomain,
              onRetryCheckupDomain: handleRetryCheckupDomain,
              onOpenExcluded: () => {
                setSidebarSelection({ kind: 'excluded' });
                void persisted.refreshExcluded();
              },
              onOpenClientProjects: (clientId) => setSidebarSelection({ kind: 'projectSpace', clientId }),
              onRequestUninstall: (client) => setUninstallTargetClient(client),
              onSelectRecommendedInScope: () => void cleanup.handleApplySelectionOp('selectRecommendedInScope'),
              onSelectAllVisible: () => void cleanup.handleApplySelectionOp('selectAllVisible'),
              onInvertVisible: () => void cleanup.handleApplySelectionOp('invertVisible'),
              onChangeFilter: (patch) => pagination.setFilter((prev) => ({ ...prev, ...patch })),
              onChangeSearchInput: pagination.setSearchInput,
              onChangeSortOrder: pagination.setSortOrder,
              onChangeGroupsSessionsByProject: pagination.setGroupsSessionsByProject,
              onResetFilters: pagination.resetFilters,
              onRequestPage: pagination.handleRequestPage,
              onToggleItem: cleanup.handleToggleItem,
              onToggleSection: (rec) => void cleanup.handleApplySelectionOp('toggleSection', rec),
              onToggleProjectGroup: (projectId) => void cleanup.handleToggleProjectGroup(projectId),
              onExcludeProjectGroup: sidebarSelection.kind === 'client' ? persisted.handleExcludeProjectGroup : undefined,
              onExcludeItem: persisted.handleExcludeItem,
              onRevealItem: handleRevealItem,
              onRevealWorkspace: handleRevealWorkspace,
              onInspectFullTitle: (item) => void handleInspectFullTitle(item),
            }}
            workspace={{
              repoRoots,
              repoRootStatuses,
              projectSpaceClientDisplayNames,
              projectSpacesCacheRef,
              worktreesCacheRef,
              onOpenAllWorktrees: () => {
                setSidebarSelection({ kind: 'worktrees' });
                void refreshRepoRoots(true);
              },
              onToggleProjectSpaceItem: cleanup.handleToggleProjectSpaceItem,
              onToggleProjectSpaceSessions: cleanup.handleToggleProjectSpaceSessions,
              onToggleProjectSpaceProtection: cleanup.handleToggleProjectSpaceProtection,
              onAddRepoRoot: handleAddRepoRoot,
              onRemoveRepoRoot: handleRemoveRepoRoot,
              onToggleWorktreeItem: (item) => void cleanup.handleToggleWorktreeItem(item),
            }}
            history={{
              records: persisted.historyRecords,
              onDeleteRecord: persisted.handleDeleteHistoryRecord,
              onClearAll: persisted.handleClearHistory,
            }}
            excluded={{
              records: persisted.excludedRecords,
              statuses: persisted.excludedStatuses,
              onRestore: persisted.handleRestoreExcluded,
              onRestoreAll: persisted.handleRestoreAllExcluded,
              onReveal: persisted.handleRevealExcluded,
            }}
            inventory={{
              data: inventory.data,
              isCached: inventory.isCached,
              loading: inventory.isLoading,
              error: inventory.error,
              clientDisplayNames: inventoryClientDisplayNames,
              onRefresh: () => void inventory.refreshInventory(),
              onReveal: (entryId) => void persisted.handleRevealInventoryItem(entryId),
              onPreviewCleanup: persisted.handlePreviewInventoryCleanup,
              onExecuteCleanup: persisted.handleExecuteInventoryCleanup,
            }}
            devCache={{
              snapshot: devCaches.devCacheSnapshot,
              loading: devCaches.loadingDevCache,
              error: devCaches.devCacheError,
              onRescan: () => void devCaches.loadDevCaches(true),
              onPreview: devCaches.handlePreviewDevCache,
              onExecute: devCaches.handleExecuteDevCache,
              onRevealPath: devCaches.handleRevealDevCachePath,
              onAddRepoRoot: devCaches.handleAddDevCacheRepoRoot,
              onAddRepoRootPath: devCaches.handleAddDevCacheRepoRootPath,
              onRemoveRepoRoot: devCaches.handleRemoveDevCacheRepoRoot,
            }}
            plugins={{
              plugins: pluginsManager.plugins,
              builtInClients: pluginsManager.builtInClients,
              loadingPlugins: pluginsManager.loadingPlugins,
              registryResponse: pluginsManager.registryResponse,
              loadingRegistry: pluginsManager.loadingRegistry,
              registryError: pluginsManager.registryError,
              busyPluginId: pluginsManager.busyPluginId,
              onToggleEnabled: pluginsManager.handleTogglePluginEnabled,
              onReloadPlugins: pluginsManager.handleReloadPlugins,
              onRefreshRegistry: pluginsManager.handleRefreshRegistry,
              onInstallFromRegistry: pluginsManager.handleInstallFromRegistry,
              onImportLocal: pluginsManager.handleImportLocalPlugin,
              onRemovePlugin: pluginsManager.handleRemovePlugin,
            }}
          />
        </div>

        <BottomActionBar
          visible={showBottomActionBar}
          selection={showSafeOverview ? EMPTY_SELECTION : selectionSummary}
          isScanning={isScanning}
          isCleaning={isCleaning}
          lastCleanupResult={cleanup.lastCleanupResult}
          celebrationKey={cleanup.celebrationKey}
          celebration={resolveCelebration(themeDefinitionForKey(theme.resolved.key))}
          platform={platform}
          onClearSelection={() => void cleanup.handleApplySelectionOp('clearAll')}
          onRequestTrash={() => {
            cleanup.previewOriginRef.current = 'manual';
            void cleanup.handleRequestTrash();
          }}
          onDismissResult={() => cleanup.setLastCleanupResult(null)}
          onOpenHistory={() => setSidebarSelection({ kind: 'history' })}
        />
      </main>

      <AppModals
        core={core}
        scanId={scanId}
        platform={platform}
        pendingRiskItem={cleanup.pendingRiskItem}
        onCancelRisk={() => cleanup.setPendingRiskItem(null)}
        onConfirmRisk={() => void cleanup.handleConfirmRisk()}
        trashPreview={cleanup.trashPreview}
        isCleaning={isCleaning}
        trashStaleError={cleanup.trashStaleError}
        onCancelTrashPreview={cleanup.handleCancelTrashPreview}
        onExecuteTrash={(ack) => void cleanup.handleExecuteTrash(ack)}
        onRefreshTrashPreview={() => void cleanup.handleRequestTrash()}
        inspectedItem={inspectedItem}
        onCloseInspectedItem={() => setInspectedItem(null)}
        onCopyText={handleCopyText}
        onRevealItem={handleRevealItem}
        uninstallTargetClient={uninstallTargetClient}
        onCloseUninstall={() => setUninstallTargetClient(null)}
        onUninstallRevision={setReportRevision}
        onRefreshReportSnapshot={refreshReportSnapshot}
        onRefreshHistory={persisted.refreshHistory}
        onRefreshDiskCapacity={persisted.refreshDiskCapacity}
        onCoreError={handleCoreError}
        updatesEnabled={updatesEnabled}
        updateInfo={updater.updateInfo}
        isInstallingUpdate={updater.isInstallingUpdate}
        onInstallUpdate={() => void updater.handleInstallUpdate()}
        onCloseUpdate={() => updater.setUpdateInfo(null)}
        seasonalInvitationShown={theme.invitation === 'shown'}
        onAcceptSeasonalInvitation={(origin) => theme.acceptInvitation({ origin })}
        onDismissSeasonalInvitation={theme.dismissInvitation}
      />
    </div>
  );
}
