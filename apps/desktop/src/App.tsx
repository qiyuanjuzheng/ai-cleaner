import { invoke } from '@tauri-apps/api/core';
import { AlertTriangle, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppExtensions, AppSelection } from './appExtensions';
import { AuroraBackdrop } from './components/AuroraBackdrop';
import { BottomActionBar } from './components/BottomActionBar';
import { resolveCelebration } from './components/CelebrationBurst';
import { FullTitleModal } from './components/FullTitleModal';
import { Presence, useRetainedValue } from './components/Presence';
import { RiskConfirmDialog } from './components/RiskConfirmDialog';
import { SeasonalInvitationDialog } from './components/SeasonalInvitationDialog';
import { Sidebar } from './components/Sidebar';
import { Toolbar } from './components/Toolbar';
import { TrashConfirmationModal } from './components/TrashConfirmationModal';
import { ToastProvider, useToast } from './components/ToastNotice';
import type { UpdateAvailableResult, UpdateCheckStatus } from './components/UpdateModal';
import {
  DEFAULT_LANGUAGE_PREFERENCE,
  LocaleProvider,
  buildLocalizedSearchHints,
  setPluginLocaleCatalog,
  useI18n,
} from './i18n';
import { formatTimeShort } from './lib/format';
import {
  fetchPluginRegistry,
  importLocalPlugin,
  installRegistryPlugin,
  pickLocalPluginSource,
  removeInstalledPlugin,
  type PluginRegistryEntry,
  type RegistryFetchResponse,
} from './lib/pluginHost';
import { matchShortcutEvent } from './lib/shortcuts';
import { resolveToolbarRefresh } from './lib/toolbarRefresh';
import {
  accentColorForToken,
  clientAccentById,
  EXCLUDED_ACCENT_FILL,
  setPluginBrandingCatalog,
} from './lib/theme';
import type { BootThemeResult } from './lib/bootTheme';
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
import {
  applyItemToggle,
  areItemGroupsEqual,
  areProjectGroupsEqual,
  ITEMS_PAGE_SIZE,
  type ItemPage,
} from './lib/virtualRows';
import { CoreClient, CoreRpcError, isTauriRuntime, ScanNotFoundError } from './rpc/client';
import type {
  BuiltInClientPackDTO,
  CleanableItemDTO,
  CleanupHistoryRecordDTO,
  CleanupResultDTO,
  ClientSummaryDTO,
  DevCacheExecuteResultDTO,
  DevCachePreviewResultDTO,
  DevCacheSnapshotDTO,
  DiskCapacityDTO,
  ExcludedItemRecordDTO,
  FilterDTO,
  InstalledPluginDTO,
  ItemGroupBy,
  ItemGroupDTO,
  ItemSortOrder,
  LanguagePreference,
  MenuActionId,
  PlatformKind,
  ProjectItemGroupDTO,
  ProjectSpaceSummaryDTO,
  RepoRootDTO,
  ReportSummaryDTO,
  ScanCategory,
  ScanProgressNotification,
  ScopeDTO,
  SelectionSummaryDTO,
  TrashPreviewResponse,
} from './rpc/types';
import { ItemListView } from './views/ItemListView';
import { SafeCleanView } from './views/SafeCleanView';

const CleanupHistoryView = lazy(() => import('./views/CleanupHistoryView').then((module) => ({ default: module.CleanupHistoryView })));
const DevCacheView = lazy(() => import('./views/DevCacheView').then((module) => ({ default: module.DevCacheView })));
const ExcludedItemsView = lazy(() => import('./views/ExcludedItemsView').then((module) => ({ default: module.ExcludedItemsView })));
const InventoryView = lazy(() => import('./views/InventoryView').then((module) => ({ default: module.InventoryView })));
const PluginsView = lazy(() => import('./views/PluginsView').then((module) => ({ default: module.PluginsView })));
const ProjectSpaceView = lazy(() => import('./views/ProjectSpaceView').then((module) => ({ default: module.ProjectSpaceView })));
const WorktreesView = lazy(() => import('./views/WorktreesView').then((module) => ({ default: module.WorktreesView })));
const UninstallDialog = lazy(() => import('./components/UninstallDialog').then((module) => ({ default: module.UninstallDialog })));
const UpdateModal = lazy(() => import('./components/UpdateModal').then((module) => ({ default: module.UpdateModal })));

const OVERVIEW_SELECTION = { kind: 'allClients' } as const;

const EMPTY_SELECTION: SelectionSummaryDTO = {
  selectionRevision: 0,
  selectedCount: 0,
  selectedBytes: 0,
  hasNotRecommended: false,
};

/** 启动后延迟自动检查更新的等待时长：让首帧与 Kiroween 邀请弹窗先落定，避免弹窗叠加。 */
export const AUTO_UPDATE_CHECK_DELAY_MS = 4000;

type ItemQueryParams = Omit<Parameters<CoreClient['queryItems']>[0], 'offset' | 'limit'>;

interface ItemPageRequest {
  params: ItemQueryParams;
  selectionRevision: number;
  requestedPages: Set<number>;
  hasLayout: boolean;
  hasGroupSummary: boolean;
  groupSummaryPending: boolean;
}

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

function defaultEnabledSafeCategories(summary: ReportSummaryDTO | null): Set<ScanCategory> {
  const next = new Set<ScanCategory>();
  for (const bucket of summary?.safeBuckets ?? []) {
    if (bucket.itemCount > 0) {
      next.add(bucket.category);
    }
  }
  return next;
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
  const { selectTheme } = theme;
  const effectiveTheme = theme.resolved.scheme;
  const themeChoice = theme.choice;

  const [platform, setPlatform] = useState<PlatformKind>(() => initialPlatform ?? 'macos');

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
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateAvailableResult | null>(null);
  const [isInstallingUpdate, setIsInstallingUpdate] = useState(false);

  // Scan state
  const [scanId, setScanId] = useState<string | null>(null);
  const scanIdRef = useRef<string | null>(null);
  const [activeScanId, setActiveScanId] = useState<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgressNotification | null>(null);
  const [reportRevision, setReportRevision] = useState(0);
  const [reportSummary, setReportSummary] = useState<ReportSummaryDTO | null>(null);
  const [clients, setClients] = useState<ClientSummaryDTO[]>([]);
  const [overviewMode, setOverviewMode] = useState<'safe' | 'details'>('safe');
  const [enabledSafeCategories, setEnabledSafeCategories] = useState<Set<ScanCategory>>(() => new Set());
  const previewOriginRef = useRef<'safeOverview' | 'manual'>('manual');

  // Items query & virtual pagination state
  const [filter, setFilter] = useState<FilterDTO>({ age: 'all' });
  const [searchInput, setSearchInput] = useState('');
  const [sortOrder, setSortOrder] = useState<ItemSortOrder>('sizeDesc');
  const [groupsSessionsByProject, setGroupsSessionsByProject] = useState(true);
  const [groups, setGroups] = useState<ItemGroupDTO[]>([]);
  const [projectGroups, setProjectGroups] = useState<ProjectItemGroupDTO[] | undefined>(undefined);
  const [totalItems, setTotalItems] = useState(0);
  const [pageItems, setPageItems] = useState<ReadonlyMap<number, ItemPage>>(() => new Map());
  const [scopeUnfilteredGroups, setScopeUnfilteredGroups] = useState<ItemGroupDTO[] | null>(null);
  const pageRequestRef = useRef<ItemPageRequest | null>(null);

  // Selection & Cleanup state
  const [selectionSummary, setSelectionSummary] = useState<SelectionSummaryDTO>(EMPTY_SELECTION);
  const [pendingRiskItem, setPendingRiskItem] = useState<CleanableItemDTO | null>(null);
  const [trashPreview, setTrashPreview] = useState<TrashPreviewResponse | null>(null);
  const [trashStaleError, setTrashStaleError] = useState<string | null>(null);
  const [isCleaning, setIsCleaning] = useState(false);
  // 扫描或清理进行中时推迟季节邀请（需求 7.10）。
  const { setInvitationBusy } = theme;
  useEffect(() => {
    setInvitationBusy(isScanning || isCleaning);
  }, [isCleaning, isScanning, setInvitationBusy]);
  const [lastCleanupResult, setLastCleanupResult] = useState<CleanupResultDTO | null>(null);
  const [celebrationKey, setCelebrationKey] = useState(0);

  // Persisted domain data
  const [historyRecords, setHistoryRecords] = useState<CleanupHistoryRecordDTO[]>([]);
  const [excludedRecords, setExcludedRecords] = useState<ExcludedItemRecordDTO[]>([]);
  const [excludedStatuses, setExcludedStatuses] = useState<Record<string, boolean>>({});
  const [repoRoots, setRepoRoots] = useState<RepoRootDTO[]>([]);
  const [repoRootStatuses, setRepoRootStatuses] = useState<Record<string, boolean>>({});
  const [diskCapacity, setDiskCapacity] = useState<DiskCapacityDTO | null>(null);
  const [diskUnavailable, setDiskUnavailable] = useState(false);

  // Client plugins state
  const [plugins, setPlugins] = useState<InstalledPluginDTO[]>([]);
  const [builtInClients, setBuiltInClients] = useState<BuiltInClientPackDTO[]>([]);
  const [loadingPlugins, setLoadingPlugins] = useState(false);
  const [registryResponse, setRegistryResponse] = useState<RegistryFetchResponse | null>(null);
  const [loadingRegistry, setLoadingRegistry] = useState(false);
  const [registryError, setRegistryError] = useState<unknown>(null);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const registryFetchedOnceRef = useRef(false);

  // Dev Caches state
  const [devCacheSnapshot, setDevCacheSnapshot] = useState<DevCacheSnapshotDTO | null>(null);
  const [loadingDevCache, setLoadingDevCache] = useState(false);
  const [devCacheError, setDevCacheError] = useState<string | null>(null);
  const devCacheLoadedRef = useRef(false);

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

  // Modals
  const [inspectedItem, setInspectedItem] = useState<CleanableItemDTO | null>(null);
  const [uninstallTargetClient, setUninstallTargetClient] = useState<ClientSummaryDTO | null>(null);
  // 模态框关闭时数据立即清空；保留最后的内容供退出动画期间显示。
  const retainedRiskItem = useRetainedValue(pendingRiskItem);
  const retainedTrashPreview = useRetainedValue(trashPreview);
  const retainedInspectedItem = useRetainedValue(inspectedItem);
  const retainedUninstallClient = useRetainedValue(uninstallTargetClient);

  useEffect(() => {
    document.documentElement.dataset.platform = platform;
  }, [platform]);

  const showToast = useCallback(
    (message: string, durationMs = 2200) => {
      toast.info(message, durationMs);
    },
    [toast],
  );

  const clearScanResults = useCallback(() => {
    scanIdRef.current = null;
    pageRequestRef.current = null;
    projectSpacesCacheRef.current = null;
    worktreesCacheRef.current = null;
    setScanId(null);
    setReportSummary(null);
    setClients([]);
    setGroups([]);
    setProjectGroups(undefined);
    setTotalItems(0);
    setPageItems(new Map());
    setScopeUnfilteredGroups(null);
    setSelectionSummary(EMPTY_SELECTION);
    setPendingRiskItem(null);
    setTrashPreview(null);
    setTrashStaleError(null);
    setInspectedItem(null);
    setLastCleanupResult(null);
    setEnabledSafeCategories(new Set());
    previewOriginRef.current = 'manual';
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

  const refreshHistory = useCallback(async () => {
    try {
      const res = await core.listHistory();
      setHistoryRecords(res.records);
    } catch (err) {
      handleCoreError(err);
    }
  }, [core, handleCoreError]);

  const refreshExcluded = useCallback(async () => {
    try {
      const res = await core.listExcluded();
      setExcludedRecords(res.records);
      setExcludedStatuses(res.statuses);
    } catch (err) {
      handleCoreError(err);
    }
  }, [core, handleCoreError]);

  const refreshRepoRoots = useCallback(
    async (silent = false) => {
      if (typeof core.listRepoRoots !== 'function') return;
      try {
        const res = await core.listRepoRoots();
        if (res && Array.isArray(res.roots)) {
          setRepoRoots(res.roots);
          setRepoRootStatuses(res.statuses ?? {});
        }
      } catch (err) {
        if (!silent) {
          handleCoreError(err);
        }
      }
    },
    [core, handleCoreError]
  );

  const refreshDiskCapacity = useCallback(async () => {
    try {
      const cap = await core.getDiskCapacity();
      setDiskCapacity(cap);
      setDiskUnavailable(cap.total === null || cap.available === null);
    } catch {
      setDiskUnavailable(true);
    }
  }, [core]);

  const applyPluginCatalogs = useCallback((nextPlugins: InstalledPluginDTO[]) => {
    setPlugins(nextPlugins);
    setPluginBrandingCatalog(nextPlugins);
    setPluginLocaleCatalog(nextPlugins);
  }, []);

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
    []
  );

  const refreshPlugins = useCallback(
    async (silent = false) => {
      if (typeof core.listPlugins !== 'function') return;
      setLoadingPlugins(true);
      try {
        const res = await core.listPlugins();
        if (res && Array.isArray(res.plugins)) {
          applyPluginCatalogs(res.plugins);
        }
        if (res && Array.isArray(res.builtInClients)) {
          setBuiltInClients(res.builtInClients);
        }
      } catch (err) {
        if (!silent) {
          handleCoreError(err);
        }
      } finally {
        setLoadingPlugins(false);
      }
    },
    [applyPluginCatalogs, core, handleCoreError]
  );

  const {
    data: inventoryData,
    isCached: inventoryIsCached,
    isLoading: loadingInventory,
    issueCount: inventoryIssueCount,
    loadInventory,
    refreshInventory,
    invalidateInventory,
  } = useInventory(core, handleCoreError);

  const handleRevealInventoryItem = useCallback(
    async (entryId: string) => {
      if (typeof core.revealInventoryItem !== 'function') return;
      try {
        await core.revealInventoryItem(entryId);
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, handleCoreError]
  );

  const loadDevCaches = useCallback(
    async (forceRefresh: boolean) => {
      if (typeof core.scanDevCaches !== 'function') return;
      if (!forceRefresh && devCacheLoadedRef.current) return;
      setLoadingDevCache(true);
      setDevCacheError(null);
      try {
        const snap = await core.scanDevCaches(forceRefresh);
        setDevCacheSnapshot(snap);
        devCacheLoadedRef.current = true;
      } catch (err) {
        setDevCacheError(localizeError(err));
      } finally {
        setLoadingDevCache(false);
      }
    },
    [core, localizeError]
  );

  const handlePreviewDevCache = useCallback(
    async (snapshotID: string, itemIDs: string[]): Promise<DevCachePreviewResultDTO | null> => {
      try {
        return await core.previewDevCacheCleanup(snapshotID, itemIDs);
      } catch (err) {
        handleCoreError(err);
        return null;
      }
    },
    [core, handleCoreError]
  );

  const handleExecuteDevCache = useCallback(
    async (snapshotID: string, itemIDs: string[]): Promise<DevCacheExecuteResultDTO | null> => {
      try {
        const res = await core.executeDevCacheCleanup(snapshotID, itemIDs);
        setDevCacheSnapshot(res.snapshot);
        devCacheLoadedRef.current = true;
        void refreshHistory();
        void refreshDiskCapacity();
        return res;
      } catch (err) {
        handleCoreError(err);
        return null;
      }
    },
    [core, handleCoreError, refreshDiskCapacity, refreshHistory]
  );

  const handleRevealDevCachePath = useCallback(
    async (snapshotID: string, itemID: string) => {
      try {
        await core.revealDevCacheItem(snapshotID, itemID);
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, handleCoreError]
  );

  const handleAddDevCacheRepoRoot = useCallback(async () => {
    try {
      const picked = await core.transport.pickDirectory(t('worktrees.scanFolders.pickTitle'));
      if (!picked) return;
      await core.addRepoRoot({ path: picked });
      await refreshRepoRoots(true);
      await loadDevCaches(true);
    } catch (err) {
      handleCoreError(err);
    }
  }, [core, handleCoreError, loadDevCaches, refreshRepoRoots, t]);

  const handleRefreshRegistry = useCallback(async (forceRefresh: boolean) => {
    if (!forceRefresh && registryFetchedOnceRef.current) return;
    registryFetchedOnceRef.current = true;
    setLoadingRegistry(true);
    setRegistryError(null);
    try {
      const res = await fetchPluginRegistry(forceRefresh);
      setRegistryResponse(res);
    } catch (err) {
      if (!isTauriRuntime() && !(typeof err === 'object' && err !== null && 'code' in err)) {
        setRegistryError({
          code: 'plugins.hostUnavailable',
          message: 'Community registry and local import are only available in the desktop app.',
        });
      } else {
        setRegistryError(err);
      }
    } finally {
      setLoadingRegistry(false);
    }
  }, []);

  const handleReloadPlugins = useCallback(async () => {
    if (typeof core.reloadPlugins !== 'function') return;
    setLoadingPlugins(true);
    try {
      const res = await core.reloadPlugins();
      if (res && Array.isArray(res.plugins)) {
        applyPluginCatalogs(res.plugins);
        clearSidebarIfPluginInactive(res.plugins);
      }
      if (res && Array.isArray(res.builtInClients)) {
        setBuiltInClients(res.builtInClients);
      }
      invalidateInventory();
    } catch (err) {
      handleCoreError(err);
    } finally {
      setLoadingPlugins(false);
    }
  }, [applyPluginCatalogs, clearSidebarIfPluginInactive, core, handleCoreError, invalidateInventory]);

  const handleTogglePluginEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      if (typeof core.setPluginEnabled !== 'function') return;
      setBusyPluginId(id);
      try {
        const res = await core.setPluginEnabled(id, enabled);
        let nextPlugins: InstalledPluginDTO[] | null = null;
        let nextBuiltIn: BuiltInClientPackDTO[] | null = null;
        if (typeof core.listPlugins === 'function') {
          const listRes = await core.listPlugins();
          if (listRes && Array.isArray(listRes.plugins)) {
            nextPlugins = listRes.plugins;
          }
          if (listRes && Array.isArray(listRes.builtInClients)) {
            nextBuiltIn = listRes.builtInClients;
          }
        }
        if (nextPlugins) {
          applyPluginCatalogs(nextPlugins);
          if (!enabled && res?.plugin) {
            clearSidebarIfPluginInactive(nextPlugins, id);
          }
        } else if (res?.plugin) {
          const updatedPlugin = res.plugin;
          setPlugins((prev) => {
            const updated = prev.map((p) => (p.id === id ? updatedPlugin : p));
            setPluginBrandingCatalog(updated);
            setPluginLocaleCatalog(updated);
            return updated;
          });
          if (!enabled) {
            clearSidebarIfPluginInactive([updatedPlugin], id);
          }
        }
        if (nextBuiltIn) {
          setBuiltInClients(nextBuiltIn);
        } else if (res?.builtInClient) {
          const updatedBuiltIn = res.builtInClient;
          setBuiltInClients((prev) => prev.map((c) => (c.id === id ? updatedBuiltIn : c)));
        }
        invalidateInventory();
      } catch (err) {
        handleCoreError(err);
        throw err;
      } finally {
        setBusyPluginId(null);
      }
    },
    [applyPluginCatalogs, clearSidebarIfPluginInactive, core, handleCoreError, invalidateInventory]
  );

  const handleInstallFromRegistry = useCallback(
    async (entry: PluginRegistryEntry) => {
      setBusyPluginId(entry.id);
      try {
        if (!isTauriRuntime()) {
          throw {
            code: 'plugins.hostUnavailable',
            message: 'Community registry and local import are only available in the desktop app.',
          };
        }
        await installRegistryPlugin(entry.id);
        if (typeof core.reloadPlugins === 'function') {
          const res = await core.reloadPlugins();
          if (res && Array.isArray(res.plugins)) {
            applyPluginCatalogs(res.plugins);
          }
        }
        invalidateInventory();
      } catch (err) {
        handleCoreError(err);
        throw err;
      } finally {
        setBusyPluginId(null);
      }
    },
    [applyPluginCatalogs, core, handleCoreError, invalidateInventory]
  );

  const handleImportLocalPlugin = useCallback(
    async (mode: 'directory' | 'file'): Promise<boolean> => {
      try {
        if (!isTauriRuntime()) {
          handleCoreError({
            code: 'plugins.hostUnavailable',
            message: 'Community registry and local import are only available in the desktop app.',
          });
          return false;
        }
        const title = mode === 'directory' ? t('plugins.importDir') : t('plugins.importFile');
        const sourcePath = await pickLocalPluginSource(mode, title);
        if (!sourcePath) {
          return false;
        }
        setLoadingPlugins(true);
        await importLocalPlugin(sourcePath);
        if (typeof core.reloadPlugins === 'function') {
          const res = await core.reloadPlugins();
          if (res && Array.isArray(res.plugins)) {
            applyPluginCatalogs(res.plugins);
          }
        }
        invalidateInventory();
        return true;
      } catch (err) {
        handleCoreError(err);
        return false;
      } finally {
        setLoadingPlugins(false);
      }
    },
    [applyPluginCatalogs, core, handleCoreError, invalidateInventory, t]
  );

  const handleRemovePlugin = useCallback(
    async (id: string) => {
      setBusyPluginId(id);
      try {
        if (!isTauriRuntime()) {
          throw {
            code: 'plugins.hostUnavailable',
            message: 'Community registry and local import are only available in the desktop app.',
          };
        }
        await removeInstalledPlugin(id);
        if (typeof core.reloadPlugins === 'function') {
          const res = await core.reloadPlugins();
          const nextPlugins = res && Array.isArray(res.plugins) ? res.plugins : [];
          applyPluginCatalogs(nextPlugins);
          clearSidebarIfPluginInactive(nextPlugins, id);
        } else {
          clearSidebarIfPluginInactive([], id);
        }
        invalidateInventory();
      } catch (err) {
        handleCoreError(err);
        throw err;
      } finally {
        setBusyPluginId(null);
      }
    },
    [applyPluginCatalogs, clearSidebarIfPluginInactive, core, handleCoreError, invalidateInventory]
  );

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
    [core]
  );

  // Initial handshake and bootstrap
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const hello = await core.handshake();
        if (cancelled) return;
        setPlatform(hello.platform);

        // 已保存的主题设置由启动序列与 ThemeProvider 处理，这里不再读取。
        await Promise.allSettled([
          refreshHistory(),
          refreshExcluded(),
          refreshRepoRoots(true),
          refreshDiskCapacity(),
          refreshPlugins(true),
        ]);
      } catch (err) {
        if (!cancelled) {
          handleCoreError(err);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    core,
    handleCoreError,
    refreshDiskCapacity,
    refreshExcluded,
    refreshHistory,
    refreshPlugins,
    refreshRepoRoots,
  ]);

  // 60s heartbeat + disk refresh while visible (ADR 0001 §6.4)
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void core.ping().catch(() => {});
        void refreshDiskCapacity();
      }
    }, 60_000);
    return () => window.clearInterval(interval);
  }, [core, refreshDiskCapacity]);

  // Subscribe to sidecar scan notifications
  useEffect(() => {
    return core.transport.onNotification((note) => {
      if (note.method === 'scan.progress') {
        setScanProgress(note.params);
      } else if (note.method === 'scan.completed') {
        const { scanId: completedScanId, status, reportRevision: nextRev, summary, error } = note.params;
        setIsScanning(false);
        setActiveScanId(null);
        setScanProgress(null);

        if (status === 'completed' && summary) {
          scanIdRef.current = completedScanId;
          setScanId(completedScanId);
          setReportSummary(summary);
          setReportRevision(nextRev);
          setEnabledSafeCategories(defaultEnabledSafeCategories(summary));
          previewOriginRef.current = 'manual';
          setSelectionSummary(EMPTY_SELECTION);
          setLastCleanupResult(null);
          void core
            .listClients(completedScanId)
            .then((res) => {
              if (scanIdRef.current === completedScanId) setClients(res.clients);
            })
            .catch(handleCoreError);
          void refreshDiskCapacity();
        } else if (status === 'failed' && error) {
          handleCoreError(new CoreRpcError(error));
        }
      }
    });
  }, [core, handleCoreError, refreshDiskCapacity]);

  // Debounce search input -> filter.search
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFilter((prev) => {
        const nextSearch = searchInput.trim() || null;
        if ((prev.search ?? null) === nextSearch) return prev;
        return { ...prev, search: nextSearch };
      });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const currentScope: ScopeDTO = useMemo(() => {
    if (sidebarSelection.kind === 'client') {
      return { kind: 'client', clientId: sidebarSelection.clientId };
    }
    return { kind: 'all' };
  }, [sidebarSelection]);

  const isListPage = sidebarSelection.kind === 'allClients' || sidebarSelection.kind === 'client';
  const hasSafeBuckets = Array.isArray(reportSummary?.safeBuckets);
  const showSafeOverview =
    sidebarSelection.kind === 'allClients' &&
    reportSummary !== null &&
    overviewMode === 'safe' &&
    hasSafeBuckets;
  const activeGroupBy: ItemGroupBy =
    filter.category === 'sessions' && groupsSessionsByProject ? 'project' : 'recommendation';
  const effectiveFilter: FilterDTO = useMemo(
    () => ({ ...filter, ...buildLocalizedSearchHints(filter.search, locale, t) }),
    [filter, locale, t]
  );

  // Only a change to the report or query can change which item belongs at an offset.
  const itemQuery = useMemo<ItemQueryParams | null>(() => {
    if (!scanId || !reportSummary || !isListPage || showSafeOverview) return null;
    return {
      scanId,
      scope: currentScope,
      filter: effectiveFilter,
      sort: sortOrder,
      ...(activeGroupBy === 'project' ? { groupBy: activeGroupBy } : {}),
    };
  }, [scanId, reportSummary, isListPage, showSafeOverview, currentScope, effectiveFilter, sortOrder, activeGroupBy, reportRevision]);
  const { selectionRevision } = selectionSummary;

  const fetchPage = useCallback(async (request: ItemPageRequest, pageIndex: number, groupsOnly = false) => {
    if (groupsOnly) {
      if (request.hasGroupSummary || request.groupSummaryPending || request.requestedPages.size > 0) return;
      request.groupSummaryPending = true;
    } else {
      if (request.requestedPages.has(pageIndex)) return;
      request.requestedPages.add(pageIndex);
    }
    const queryPage = () => core.queryItems({
      ...request.params,
      offset: pageIndex * ITEMS_PAGE_SIZE,
      limit: groupsOnly ? 1 : ITEMS_PAGE_SIZE,
    });
    try {
      const res = await queryPage().catch((err: unknown) => {
        const transient = err instanceof TypeError || (err instanceof CoreRpcError && (
          err.errorName === 'SIDECAR_TIMEOUT' ||
          err.errorName === 'SIDECAR_CHANNEL_CLOSED' ||
          err.errorName === 'SIDECAR_WRITE_FAILED'
        ));
        if (!transient || pageRequestRef.current !== request) throw err;
        return queryPage();
      });
      if (pageRequestRef.current !== request) return;
      if (!request.hasGroupSummary) {
        request.hasLayout = true;
        request.hasGroupSummary = true;
        setGroups((prev) => (areItemGroupsEqual(prev, res.groups) ? prev : res.groups));
        setProjectGroups((prev) => {
          const next = request.params.groupBy === 'project' ? res.projectGroups : undefined;
          return areProjectGroupsEqual(prev, next) ? prev : next;
        });
        setTotalItems(res.total);
      }
      if (!groupsOnly) {
        setPageItems((prev) => {
          const previousItems = prev.get(pageIndex)?.items;
          const items = res.items.map((item, index) => {
            const previous = previousItems?.[index];
            // Selection is the only mutable item field within the same scan report and query.
            if (previous?.id === item.id && previous.selected === item.selected) return previous;
            return item;
          });
          return new Map(prev).set(pageIndex, { items, selectionRevision: request.selectionRevision });
        });
      }
    } catch (err) {
      if (!groupsOnly) request.requestedPages.delete(pageIndex);
      if (err instanceof ScanNotFoundError || pageRequestRef.current === request) {
        handleCoreError(err);
      }
    } finally {
      if (groupsOnly) request.groupSummaryPending = false;
    }
  }, [core, handleCoreError]);

  // Set up the generation before the list requests pages for its visible range.
  useLayoutEffect(() => {
    const previous = pageRequestRef.current;
    if (!itemQuery) {
      pageRequestRef.current = null;
      setGroups([]);
      setProjectGroups(undefined);
      setTotalItems(0);
      setPageItems(new Map());
      return;
    }
    const sameQuery = previous?.params === itemQuery;
    const request: ItemPageRequest = {
      params: itemQuery,
      selectionRevision,
      requestedPages: new Set(),
      hasLayout: sameQuery && previous.hasLayout,
      hasGroupSummary: false,
      groupSummaryPending: false,
    };
    pageRequestRef.current = request;
    if (!sameQuery) setPageItems(new Map());
    // Selection refreshes keep the row bodies mounted and fetch the current viewport first.
    if (!request.hasLayout) void fetchPage(request, 0);
  }, [itemQuery, selectionRevision, fetchPage]);

  // Keep scope-level unfiltered counts accurate for client dashboard headers
  useEffect(() => {
    if (!scanId || !reportSummary || sidebarSelection.kind !== 'client') {
      setScopeUnfilteredGroups(null);
      return;
    }
    let cancelled = false;
    void core
      .queryItems({
        scanId,
        scope: { kind: 'client', clientId: sidebarSelection.clientId },
        offset: 0,
        limit: 1,
      })
      .then((res) => {
        if (!cancelled) setScopeUnfilteredGroups(res.groups);
      })
      .catch((err) => {
        if (err instanceof ScanNotFoundError) handleCoreError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [core, handleCoreError, scanId, reportSummary, sidebarSelection, reportRevision]);

  const handleRequestPage = useCallback((pageIndex: number, hasCurrentItems: boolean) => {
    const request = pageRequestRef.current;
    if (request?.params === itemQuery && request.selectionRevision === selectionRevision && request.hasLayout) {
      void fetchPage(request, pageIndex, hasCurrentItems);
    }
  }, [itemQuery, selectionRevision, fetchPage]);

  // Actions
  const handleCheckUpdates = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (!updatesEnabled || isScanning || isCleaning || isUpdating || isInstallingUpdate) return;
      setErrorBanner(null);
      setIsUpdating(true);
      try {
        const result = await invoke<UpdateCheckStatus>('check_for_updates');
        if (result.status === 'update-available') {
          setUpdateInfo(result);
        } else if (result.status === 'up-to-date') {
          // 启动自动检查走静默路径：无新版本时不打扰用户。
          if (!silent) showToast(t('app.update.upToDate', { version: result.currentVersion }));
        } else if (!silent) {
          showToast(t('app.update.noEndpoints'));
        }
      } catch (error) {
        if (silent) return;
        setErrorBanner(
          typeof error === 'object' && error !== null && 'code' in error
            ? localizeError(error)
            : typeof error === 'string'
              ? error
              : t('app.update.checkFailedFallback')
        );
      } finally {
        setIsUpdating(false);
      }
    },
    [isCleaning, isInstallingUpdate, isScanning, isUpdating, localizeError, showToast, t, updatesEnabled]
  );

  // 启动后静默检查一次更新：有新版本才弹窗，其余结果（含失败）不打扰用户。
  const autoUpdateCheckFiredRef = useRef(false);
  useEffect(() => {
    if (!updatesEnabled || autoUpdateCheckFiredRef.current) return;
    const timer = setTimeout(() => {
      if (autoUpdateCheckFiredRef.current) return;
      autoUpdateCheckFiredRef.current = true;
      void handleCheckUpdates({ silent: true });
    }, AUTO_UPDATE_CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [handleCheckUpdates, updatesEnabled]);

  const handleInstallUpdate = useCallback(async () => {
    if (!updateInfo || isInstallingUpdate) return;
    setErrorBanner(null);
    setIsInstallingUpdate(true);
    try {
      if (updateInfo.manualDownload) {
        await invoke('open_releases_page');
        setUpdateInfo(null);
      } else {
        // 成功时应用会自动重启，不会走到这里之后。
        await invoke('install_update');
      }
    } catch (error) {
      setErrorBanner(
        typeof error === 'object' && error !== null && 'code' in error
          ? localizeError(error)
          : typeof error === 'string'
            ? error
            : t('app.update.installFailedFallback')
      );
    } finally {
      setIsInstallingUpdate(false);
    }
  }, [isInstallingUpdate, localizeError, t, updateInfo]);

  const handleStartScan = useCallback(async () => {
    if (isScanning || isCleaning || isUpdating) return;
    setErrorBanner(null);
    clearScanResults();
    cancelRequestedRef.current = false;
    setIsScanning(true);
    setScanProgress(null);
    if (
      sidebarSelection.kind === 'projectSpace' ||
      sidebarSelection.kind === 'history' ||
      sidebarSelection.kind === 'excluded' ||
      sidebarSelection.kind === 'plugins' ||
      sidebarSelection.kind === 'extension'
    ) {
      setSidebarSelection(OVERVIEW_SELECTION);
    }
    try {
      const res = await core.startScan();
      setActiveScanId(res.scanId);
      if (cancelRequestedRef.current) {
        void core.cancelScan(res.scanId).catch(() => {});
      }
    } catch (err) {
      setIsScanning(false);
      setActiveScanId(null);
      handleCoreError(err);
    }
  }, [clearScanResults, core, handleCoreError, isCleaning, isScanning, isUpdating, sidebarSelection.kind]);

  const handleCancelScan = useCallback(async () => {
    cancelRequestedRef.current = true;
    if (!activeScanId) return;
    try {
      await core.cancelScan(activeScanId);
    } catch (err) {
      if (err instanceof CoreRpcError && err.errorName === 'SCAN_NOT_FOUND') {
        setIsScanning(false);
        setActiveScanId(null);
        setScanProgress(null);
        return;
      }
      handleCoreError(err);
    }
  }, [activeScanId, core, handleCoreError]);

  // 持久化与失败处理由 ThemeController 负责（需求 3.6、3.13）。
  // ThemePanel：以被点击卡片的中心为过渡原点，面板由 Toolbar 随即关闭。
  const handleSelectThemeFromPanel = useCallback(
    (choice: ThemeChoice, originRect: DOMRect) => {
      selectTheme(choice, { source: 'panel', origin: rectCenter(originRect) });
    },
    [selectTheme]
  );

  const handleToggleItem = useCallback(
    async (item: CleanableItemDTO) => {
      if (!scanId || item.hardProtectionReason) return;
      if (!item.selected && item.recommendation === 'notRecommended') {
        setPendingRiskItem(item);
        return;
      }
      const previousParams = pageRequestRef.current?.params;
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggle',
          scope: currentScope,
          filter: effectiveFilter,
          itemIds: [item.id],
        });
        if (scanIdRef.current !== scanId) return;
        if (
          previousParams &&
          pageRequestRef.current?.params === previousParams &&
          nextSel.selectionRevision > 0
        ) {
          // Each acknowledged toggle advances the sidecar by +1; patch pages at rev - 1 so
          // consecutive rapid clicks stay incremental and never mark sibling rows pending.
          setPageItems((current) =>
            applyItemToggle(current, item.id, nextSel.selectionRevision - 1, nextSel.selectionRevision),
          );
        }
        setSelectionSummary((current) => (nextSel.selectionRevision > current.selectionRevision ? nextSel : current));
      } catch (err) {
        if (err instanceof CoreRpcError && err.code === -32005) {
          if (scanIdRef.current === scanId) setPendingRiskItem(item);
        } else {
          handleCoreError(err);
        }
      }
    },
    [core, currentScope, effectiveFilter, handleCoreError, scanId]
  );

  const handleConfirmRisk = useCallback(async () => {
    if (!scanId || !pendingRiskItem) return;
    const target = pendingRiskItem;
    const previousParams = pageRequestRef.current?.params;
    setPendingRiskItem(null);
    try {
      const nextSel = await core.confirmRisk(scanId, target.id);
      if (scanIdRef.current !== scanId) return;
      if (
        previousParams &&
        pageRequestRef.current?.params === previousParams &&
        nextSel.selectionRevision > 0
      ) {
        setPageItems((current) =>
          applyItemToggle(current, target.id, nextSel.selectionRevision - 1, nextSel.selectionRevision, true),
        );
      }
      setSelectionSummary((current) => (nextSel.selectionRevision > current.selectionRevision ? nextSel : current));
    } catch (err) {
      handleCoreError(err);
    }
  }, [core, handleCoreError, pendingRiskItem, scanId]);

  const handleApplySelectionOp = useCallback(
    async (
      op:
        | 'selectRecommendedInScope'
        | 'toggleSection'
        | 'selectAllVisible'
        | 'invertVisible'
        | 'clearVisible'
        | 'clearAll',
      recommendation?: 'recommended' | 'reviewSuggested'
    ) => {
      if (!scanId) return;
      try {
        const nextSel = await core.applySelection({
          scanId,
          op,
          scope: op === 'clearAll' ? null : currentScope,
          filter: op === 'clearAll' || op === 'selectRecommendedInScope' ? null : effectiveFilter,
          recommendation,
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, currentScope, effectiveFilter, handleCoreError, scanId]
  );

  const handleToggleProjectGroup = useCallback(
    async (projectId: string) => {
      if (!scanId) return;
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggleProjectGroup',
          scope: currentScope,
          filter: effectiveFilter,
          projectId,
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, currentScope, effectiveFilter, handleCoreError, scanId]
  );

  const handleToggleSafeCategory = useCallback((category: ScanCategory) => {
    setEnabledSafeCategories((prev) => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  }, []);

  const handleInspectBucket = useCallback((category: ScanCategory) => {
    setSearchInput('');
    setFilter({ age: 'all', recommendation: 'recommended', category });
    setOverviewMode('details');
  }, []);

  const handleInspectReviewSuggested = useCallback(() => {
    setSearchInput('');
    setFilter({ age: 'all', recommendation: 'reviewSuggested', category: null });
    setOverviewMode('details');
  }, []);

  const handleStartSafeClean = useCallback(async () => {
    if (!scanId || isScanning || isCleaning || isUpdating) return;
    const categories = Array.from(enabledSafeCategories);
    if (categories.length === 0) return;
    setTrashStaleError(null);
    previewOriginRef.current = 'safeOverview';
    let appliedSafeSelection = false;
    try {
      const nextSel = await core.applySelection({
        scanId,
        op: 'selectSafeBuckets',
        scope: { kind: 'all' },
        categories,
      });
      if (scanIdRef.current !== scanId) {
        previewOriginRef.current = 'manual';
        return;
      }
      appliedSafeSelection = nextSel.selectedCount > 0;
      setSelectionSummary(nextSel);
      if (nextSel.selectedCount === 0) {
        previewOriginRef.current = 'manual';
        return;
      }
      const preview = await core.previewTrash(scanId);
      if (scanIdRef.current !== scanId) {
        previewOriginRef.current = 'manual';
        return;
      }
      setTrashPreview(preview);
    } catch (err) {
      if (appliedSafeSelection && scanIdRef.current === scanId) {
        try {
          const cleared = await core.applySelection({ scanId, op: 'clearAll', scope: { kind: 'all' } });
          if (scanIdRef.current === scanId) {
            setSelectionSummary(cleared);
          }
        } catch {
          // Best-effort rollback of temporary safe-clean selection
        }
      }
      previewOriginRef.current = 'manual';
      handleCoreError(err);
    }
  }, [core, enabledSafeCategories, handleCoreError, isCleaning, isScanning, isUpdating, scanId]);

  const handleCancelTrashPreview = useCallback(() => {
    setTrashPreview(null);
    setTrashStaleError(null);
    if (previewOriginRef.current === 'safeOverview') {
      previewOriginRef.current = 'manual';
      void handleApplySelectionOp('clearAll');
    }
  }, [handleApplySelectionOp]);

  const handleRequestTrash = useCallback(async () => {
    if (!scanId || selectionSummary.selectedCount === 0 || isUpdating) return;
    setTrashStaleError(null);
    try {
      const preview = await core.previewTrash(scanId);
      if (scanIdRef.current === scanId) setTrashPreview(preview);
    } catch (err) {
      handleCoreError(err);
    }
  }, [core, handleCoreError, isUpdating, scanId, selectionSummary.selectedCount]);

  const handleExecuteTrash = useCallback(
    async (acknowledgedRisk: boolean) => {
      if (!scanId || !trashPreview || isUpdating) return;
      setIsCleaning(true);
      setTrashStaleError(null);
      try {
        const res = await core.executeTrash({
          scanId,
          confirmationToken: trashPreview.confirmationToken,
          acknowledgedNotRecommendedRisk: acknowledgedRisk,
        });
        previewOriginRef.current = 'manual';
        setTrashPreview(null);
        setReportRevision(res.reportRevision);
        setSelectionSummary(EMPTY_SELECTION);
        setLastCleanupResult(res.result);
        if (res.result.trashedCount > 0 && res.result.failedItems.length === 0 && res.result.skippedProtectedItems.length === 0) {
          setCelebrationKey((k) => k + 1);
        }
        if (res.historyError) {
          handleCoreError(new CoreRpcError(res.historyError));
        }
        await Promise.all([refreshReportSnapshot(scanId), refreshHistory(), refreshDiskCapacity()]);
      } catch (err) {
        if (err instanceof CoreRpcError && (err.code === -32006 || err.errorName === 'CONFIRMATION_TOKEN_INVALID')) {
          setTrashStaleError(t('app.trashStale'));
        } else {
          const shouldRollbackSafeSelection = previewOriginRef.current === 'safeOverview';
          previewOriginRef.current = 'manual';
          setTrashPreview(null);
          if (shouldRollbackSafeSelection && scanIdRef.current === scanId) {
            try {
              const cleared = await core.applySelection({ scanId, op: 'clearAll', scope: { kind: 'all' } });
              if (scanIdRef.current === scanId) {
                setSelectionSummary(cleared);
              }
            } catch {
              // Best-effort rollback of temporary safe-clean selection
            }
          }
          handleCoreError(err);
        }
      } finally {
        setIsCleaning(false);
      }
    },
    [core, handleCoreError, isUpdating, refreshDiskCapacity, refreshHistory, refreshReportSnapshot, scanId, t, trashPreview]
  );

  const handleExcludeItem = useCallback(
    async (item: CleanableItemDTO) => {
      if (!scanId) return;
      try {
        const res = await core.addExcluded(scanId, item.id);
        setReportRevision(res.reportRevision);
        await Promise.all([refreshReportSnapshot(scanId), refreshExcluded()]);
        showToast(t('app.excludedToast', { name: localizeItem(item).preferredTitle }));
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, handleCoreError, localizeItem, refreshExcluded, refreshReportSnapshot, scanId, showToast, t]
  );

  const handleExcludeProjectGroup = useCallback(
    async (projectId: string, name: string) => {
      if (!scanId || sidebarSelection.kind !== 'client') return;
      try {
        const res = await core.addExcludedProject(scanId, sidebarSelection.clientId, projectId);
        if (scanIdRef.current === scanId) {
          setReportRevision(res.reportRevision);
          setSelectionSummary(res.selection);
        }
        await Promise.all([refreshReportSnapshot(scanId), refreshExcluded()]);
        showToast(t('app.excludedToast', { name }));
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, handleCoreError, refreshExcluded, refreshReportSnapshot, scanId, showToast, sidebarSelection, t]
  );

  const handleRestoreExcluded = useCallback(
    async (id: string) => {
      try {
        await core.restoreExcluded(id);
        await refreshExcluded();
        if (scanId) {
          setReportRevision((r) => r + 1);
          await refreshReportSnapshot(scanId);
        }
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, handleCoreError, refreshExcluded, refreshReportSnapshot, scanId]
  );

  const handleRestoreAllExcluded = useCallback(async () => {
    try {
      await core.restoreAllExcluded();
      await refreshExcluded();
      if (scanId) {
        setReportRevision((r) => r + 1);
        await refreshReportSnapshot(scanId);
      }
    } catch (err) {
      handleCoreError(err);
    }
  }, [core, handleCoreError, refreshExcluded, refreshReportSnapshot, scanId]);

  const handleAddRepoRoot = useCallback(
    async (path: string) => {
      await core.addRepoRoot({ path });
      await refreshRepoRoots();
      if (!isScanning && !isCleaning) {
        void handleStartScan();
      }
    },
    [core, handleStartScan, isCleaning, isScanning, refreshRepoRoots]
  );

  const handleRemoveRepoRoot = useCallback(
    async (id: string) => {
      await core.removeRepoRoot(id);
      await refreshRepoRoots();
      if (scanIdRef.current && !isScanning && !isCleaning) {
        void handleStartScan();
      }
    },
    [core, handleStartScan, isCleaning, isScanning, refreshRepoRoots]
  );

  const handleToggleWorktreeItem = useCallback(
    async (item: CleanableItemDTO) => {
      if (!scanId || item.hardProtectionReason) return;
      if (!item.selected && item.recommendation === 'notRecommended') {
        setPendingRiskItem(item);
        return;
      }
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggle',
          scope: { kind: 'worktrees' },
          itemIds: [item.id],
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        if (err instanceof CoreRpcError && err.code === -32005) {
          if (scanIdRef.current === scanId) setPendingRiskItem(item);
        } else {
          handleCoreError(err);
        }
      }
    },
    [core, handleCoreError, scanId]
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
    [core, handleCoreError, scanId]
  );

  const handleRevealItem = useCallback(
    (item: CleanableItemDTO) => {
      if (!scanId) return;
      void core.revealScanItem(scanId, item.id).catch(handleCoreError);
    },
    [core, handleCoreError, scanId]
  );

  // AICL-69：项目分组头部不再展示工作区路径，文件夹图标点击后用核心 DTO 携带的路径打开目录。
  const handleRevealWorkspace = useCallback(
    (workspacePath: string) => {
      void core.revealWorkspacePath(workspacePath).catch(handleCoreError);
    },
    [core, handleCoreError]
  );

  const handleRevealExcluded = useCallback(
    (rec: ExcludedItemRecordDTO) => {
      void core.transport.revealExcludedItem(rec.id).catch(handleCoreError);
    },
    [core, handleCoreError]
  );

  const handleCopyText = useCallback(
    (text: string) => {
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(() => showToast(t('app.copiedToast')));
      }
    },
    [showToast]
  );

  const handleToggleProjectSpaceItem = useCallback(
    async (item: CleanableItemDTO, projectId: string) => {
      if (!scanId || item.hardProtectionReason) return;
      if (!item.selected && item.recommendation === 'notRecommended') {
        setPendingRiskItem(item);
        return;
      }
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggle',
          scope: { kind: 'projectSpace', projectId },
          itemIds: [item.id],
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        if (err instanceof CoreRpcError && err.code === -32005) {
          if (scanIdRef.current === scanId) setPendingRiskItem(item);
        } else {
          handleCoreError(err);
        }
      }
    },
    [core, handleCoreError, scanId]
  );

  const handleToggleProjectSpaceSessions = useCallback(
    async (sessions: CleanableItemDTO[], selectAll: boolean) => {
      if (!scanId) return;
      const targetIds = sessions
        .filter(
          (s) =>
            s.bulkSelectable &&
            !s.hardProtectionReason &&
            s.recommendation !== 'notRecommended' &&
            (selectAll ? !s.selected : s.selected)
        )
        .map((s) => s.id);
      if (targetIds.length === 0) return;
      try {
        let latest = selectionSummary;
        for (let i = 0; i < targetIds.length; i += 500) {
          if (scanIdRef.current !== scanId) return;
          latest = await core.applySelection({
            scanId,
            op: 'toggle',
            scope: { kind: 'all' },
            itemIds: targetIds.slice(i, i + 500),
          });
        }
        if (scanIdRef.current === scanId) setSelectionSummary(latest);
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, handleCoreError, scanId, selectionSummary]
  );

  const handleToggleProjectSpaceProtection = useCallback(
    async (projectId: string, nextProtected: boolean) => {
      if (!scanId) return;
      try {
        const res = await core.setProjectSpaceProtection(scanId, projectId, nextProtected);
        if (scanIdRef.current !== scanId) return;
        setSelectionSummary(res.selection);
        setReportRevision(res.reportRevision);
        await refreshReportSnapshot(scanId);
      } catch (err) {
        handleCoreError(err);
      }
    },
    [core, handleCoreError, refreshReportSnapshot, scanId]
  );

  const toolbarRefreshAction = useMemo(
    () =>
      resolveToolbarRefresh({
        selection: sidebarSelection,
        hasScanResults: reportSummary !== null,
        isScanning,
        isCleaning,
        isUpdating,
        loadingDevCache,
        loadingInventory,
        loadingPlugins,
        platform,
        t,
        onStartScan: () => void handleStartScan(),
        onRefreshDevCache: () => void loadDevCaches(true),
        onRefreshInventory: () => void refreshInventory(),
        onReloadPlugins: () => void handleReloadPlugins(),
      }),
    [
      handleReloadPlugins,
      handleStartScan,
      isCleaning,
      isScanning,
      isUpdating,
      loadDevCaches,
      loadingDevCache,
      loadingInventory,
      loadingPlugins,
      platform,
      refreshInventory,
      reportSummary,
      sidebarSelection,
      t,
    ],
  );

  // Unified menu & keyboard shortcut dispatch
  const handleMenuAction = useCallback(
    (action: MenuActionId) => {
      switch (action) {
        case 'app.checkForUpdates':
          void handleCheckUpdates();
          break;
        case 'scan.start':
          if (toolbarRefreshAction) {
            if (!toolbarRefreshAction.disabled) toolbarRefreshAction.onRefresh();
          } else {
            void handleStartScan();
          }
          break;
        case 'nav.history':
          setSidebarSelection({ kind: 'history' });
          break;
        case 'nav.excluded':
          setSidebarSelection({ kind: 'excluded' });
          break;
        case 'selection.recommended':
          if (isListPage && !showSafeOverview) void handleApplySelectionOp('selectRecommendedInScope');
          break;
        case 'selection.selectAll':
          if (isListPage && !showSafeOverview) void handleApplySelectionOp('selectAllVisible');
          break;
        case 'selection.invert':
          if (isListPage && !showSafeOverview) void handleApplySelectionOp('invertVisible');
          break;
        case 'selection.clear':
          void handleApplySelectionOp('clearAll');
          break;
      }
    },
    [
      handleApplySelectionOp,
      handleCheckUpdates,
      handleStartScan,
      isListPage,
      showSafeOverview,
      sidebarSelection.kind,
      toolbarRefreshAction,
    ]
  );

  useEffect(() => core.transport.onMenuAction(handleMenuAction), [core, handleMenuAction]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const matched = matchShortcutEvent(event, platform);
      if (matched) {
        event.preventDefault();
        handleMenuAction(matched);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleMenuAction, platform]);

  // Derived display values
  const activeClient = useMemo(() => {
    if (sidebarSelection.kind === 'client') {
      return clients.find((c) => c.id === sidebarSelection.clientId) ?? null;
    }
    return null;
  }, [clients, sidebarSelection]);

  const scopeStats = useMemo(() => {
    if (activeClient) {
      const recGroup = scopeUnfilteredGroups?.find((g) => g.recommendation === 'recommended');
      const revGroup = scopeUnfilteredGroups?.find((g) => g.recommendation === 'reviewSuggested');
      const protGroup = scopeUnfilteredGroups?.find((g) => g.recommendation === 'notRecommended');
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
  }, [activeClient, reportSummary, scopeUnfilteredGroups]);

  const historicalFreedBytes = useMemo(
    () => historyRecords.reduce((sum, r) => sum + Math.max(0, r.freedBytes), 0),
    [historyRecords]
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

  const viewportKey = `${sidebarSelection.kind}-${'clientId' in sidebarSelection ? sidebarSelection.clientId : ''}-${filter.category ?? ''}-${filter.recommendation ?? ''}-${filter.age ?? ''}-${filter.search ?? ''}-${sortOrder}-${activeGroupBy}`;

  const inventoryClientDisplayNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const client of builtInClients) {
      map[client.id] = client.name;
    }
    for (const plugin of plugins) {
      if (plugin.kind === 'client' && plugin.name) {
        map[plugin.id] = plugin.name;
      }
    }
    return map;
  }, [builtInClients, plugins]);

  const overviewModeSwitch =
    sidebarSelection.kind === 'allClients' && hasSafeBuckets ? (
      <div className="safe-clean-mode-switch">
        <div className="segmented-track" role="tablist" aria-label={t('safeClean.mode.overview')}>
          <button
            type="button"
            role="tab"
            aria-selected={false}
            className="segmented-btn"
            onClick={() => setOverviewMode('safe')}
            data-testid="safe-clean-mode-overview"
          >
            {t('safeClean.mode.overview')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={true}
            className="segmented-btn active"
            data-testid="safe-clean-mode-details"
          >
            {t('safeClean.mode.details')}
          </button>
        </div>
      </div>
    ) : undefined;

  const showBottomActionBar =
    (isListPage && (!showSafeOverview || lastCleanupResult !== null))
    || sidebarSelection.kind === 'projectSpace'
    || sidebarSelection.kind === 'worktrees';

  const ThemeDecoration = themeDefinitionForKey(theme.resolved.key)?.decoration;
  return (
    <div className="app-shell">
      {ThemeDecoration ? <ThemeDecoration key={theme.resolved.key} /> : null}
      <Sidebar
        extensionPages={extensions?.pages}
        selection={sidebarSelection}
        onSelect={(next) => {
          setSidebarSelection(next);
          if (next.kind === 'worktrees') void refreshRepoRoots(true);
          if (next.kind === 'excluded') void refreshExcluded();
          if (next.kind === 'history') void refreshHistory();
          if (next.kind === 'inventory') loadInventory();
          if (next.kind === 'devCache') void loadDevCaches(false);
          if (next.kind === 'plugins') {
            void refreshPlugins();
            void handleRefreshRegistry(false);
          }
        }}
        isScanning={isScanning}
        reportSummary={reportSummary}
        clients={clients}
        historicalFreedBytes={historicalFreedBytes}
        excludedCount={excludedRecords.length}
        inventoryIssueCount={inventoryIssueCount}
        devCacheTotalBytes={devCacheSnapshot?.totalBytes ?? 0}
        pluginCount={plugins.length}
        diskCapacity={diskCapacity}
        diskUnavailable={diskUnavailable}
        lastScanTime={formatTimeShort(reportSummary?.scannedAt, locale)}
        platform={platform}
        effectiveTheme={effectiveTheme}
        onCheckUpdates={updatesEnabled ? () => void handleCheckUpdates() : undefined}
        isCheckingUpdates={isUpdating || isInstallingUpdate}
        checkUpdatesDisabled={isScanning || isCleaning || isUpdating || isInstallingUpdate}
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

          <Suspense
            key={viewKey}
            fallback={
              <div className="detail-view">
                <div className="hero-center-stage" role="status">{t('common.loading')}</div>
              </div>
            }
          >
            <div className="detail-view motion-view-enter" data-view={sidebarSelection.kind} data-testid="detail-view">
              {ExtensionPage && <ExtensionPage core={core} platform={platform} />}
              {showSafeOverview && reportSummary && (
                <SafeCleanView
                  reportSummary={reportSummary}
                  clients={clients}
                  enabledCategories={enabledSafeCategories}
                  isScanning={isScanning}
                  isCleaning={isCleaning}
                  platform={platform}
                  effectiveTheme={effectiveTheme}
                  onToggleCategory={handleToggleSafeCategory}
                  onStartSafeClean={() => void handleStartSafeClean()}
                  onInspectBucket={handleInspectBucket}
                  onInspectReviewSuggested={handleInspectReviewSuggested}
                  onSwitchToDetails={() => setOverviewMode('details')}
                  onRescan={() => void handleStartScan()}
                />
              )}
              <ItemListView
                visible={isListPage && !showSafeOverview}
                selection={sidebarSelection.kind === 'extension' ? OVERVIEW_SELECTION : sidebarSelection}
                reportSummary={reportSummary}
                activeClient={activeClient}
                scopeStats={scopeStats}
                isScanning={isScanning}
                isCleaning={isCleaning}
                scanProgress={scanProgress}
                excludedCount={excludedRecords.length}
                filter={filter}
                searchInput={searchInput}
                sortOrder={sortOrder}
                groupsSessionsByProject={groupsSessionsByProject}
                groups={groups}
                projectGroups={projectGroups}
                total={totalItems}
                pageItems={pageItems}
                selectionRevision={selectionRevision}
                platform={platform}
                effectiveTheme={effectiveTheme}
                themeKey={theme.resolved.key}
                viewportKey={viewportKey}
                overviewModeSwitch={overviewModeSwitch}
                onStartScan={() => void handleStartScan()}
                onCancelScan={() => void handleCancelScan()}
                onOpenExcluded={() => {
                  setSidebarSelection({ kind: 'excluded' });
                  void refreshExcluded();
                }}
                onOpenClientProjects={(clientId) => setSidebarSelection({ kind: 'projectSpace', clientId })}
                onRequestUninstall={(client) => setUninstallTargetClient(client)}
                onSelectRecommendedInScope={() => void handleApplySelectionOp('selectRecommendedInScope')}
                onSelectAllVisible={() => void handleApplySelectionOp('selectAllVisible')}
                onInvertVisible={() => void handleApplySelectionOp('invertVisible')}
                onChangeFilter={(patch) => setFilter((prev) => ({ ...prev, ...patch }))}
                onChangeSearchInput={setSearchInput}
                onChangeSortOrder={setSortOrder}
                onChangeGroupsSessionsByProject={setGroupsSessionsByProject}
                onResetFilters={() => {
                  setSearchInput('');
                  setFilter({ age: 'all' });
                  setSortOrder('sizeDesc');
                  setGroupsSessionsByProject(true);
                }}
                onRequestPage={handleRequestPage}
                onToggleItem={handleToggleItem}
                onToggleSection={(rec) => void handleApplySelectionOp('toggleSection', rec)}
                onToggleProjectGroup={(projectId) => void handleToggleProjectGroup(projectId)}
                onExcludeProjectGroup={sidebarSelection.kind === 'client' ? handleExcludeProjectGroup : undefined}
                onExcludeItem={handleExcludeItem}
                onRevealItem={handleRevealItem}
                onRevealWorkspace={handleRevealWorkspace}
                onCopyPath={handleCopyText}
                onInspectFullTitle={handleInspectFullTitle}
              />

              {sidebarSelection.kind === 'projectSpace' && (
                <ProjectSpaceView
                  visible
                  core={core}
                  scanId={scanId}
                  reportRevision={reportRevision}
                  selectionRevision={selectionSummary.selectionRevision}
                  isScanning={isScanning}
                  isCleaning={isCleaning}
                  platform={platform}
                  effectiveTheme={effectiveTheme}
                  initialClientId={sidebarSelection.clientId ?? null}
                  clientDisplayNames={{
                    ...inventoryClientDisplayNames,
                    ...Object.fromEntries(clients.map((c) => [c.id, c.name])),
                  }}
                  onClientFilterChange={(nextClientId) => {
                    if (!nextClientId && sidebarSelection.clientId) {
                      setSidebarSelection({ kind: 'projectSpace' });
                    }
                  }}
                  cacheRef={projectSpacesCacheRef}
                  onOpenAllWorktrees={() => {
                    setSidebarSelection({ kind: 'worktrees' });
                    void refreshRepoRoots(true);
                  }}
                  onStartScan={() => void handleStartScan()}
                  onToggleItem={handleToggleProjectSpaceItem}
                  onToggleSessionBatch={handleToggleProjectSpaceSessions}
                  onToggleProtection={handleToggleProjectSpaceProtection}
                  onInspectFullTitle={(item) => void handleInspectFullTitle(item)}
                  onRevealItem={handleRevealItem}
                  onScanNotFound={handleCoreError}
                />
              )}

              {sidebarSelection.kind === 'worktrees' && (
                <WorktreesView
                  visible
                  core={core}
                  scanId={scanId}
                  reportRevision={reportRevision}
                  selectionRevision={selectionSummary.selectionRevision}
                  isScanning={isScanning}
                  isCleaning={isCleaning}
                  platform={platform}
                  effectiveTheme={effectiveTheme}
                  cacheRef={worktreesCacheRef}
                  repoRoots={repoRoots}
                  repoRootStatuses={repoRootStatuses}
                  onAddRepoRoot={handleAddRepoRoot}
                  onRemoveRepoRoot={handleRemoveRepoRoot}
                  onPickDirectory={(title) => core.transport.pickDirectory(title)}
                  onToggleItem={(item) => void handleToggleWorktreeItem(item)}
                  onRevealItem={handleRevealItem}
                  onStartScan={() => void handleStartScan()}
                  onBackToProjectSpace={() => setSidebarSelection({ kind: 'projectSpace' })}
                  onScanNotFound={handleCoreError}
                />
              )}

              {sidebarSelection.kind === 'history' && (
                <CleanupHistoryView
                  visible
                  records={historyRecords}
                  platform={platform}
                  effectiveTheme={effectiveTheme}
                  onDeleteRecord={async (id) => {
                    try {
                      await core.deleteHistory(id);
                      await refreshHistory();
                    } catch (err) {
                      handleCoreError(err);
                    }
                  }}
                  onClearAll={async () => {
                    try {
                      await core.clearHistory();
                      await refreshHistory();
                    } catch (err) {
                      handleCoreError(err);
                    }
                  }}
                />
              )}

              {sidebarSelection.kind === 'excluded' && (
                <ExcludedItemsView
                  visible
                  records={excludedRecords}
                  statuses={excludedStatuses}
                  platform={platform}
                  effectiveTheme={effectiveTheme}
                  onRestore={handleRestoreExcluded}
                  onRestoreAll={handleRestoreAllExcluded}
                  onReveal={handleRevealExcluded}
                  onCopyPath={handleCopyText}
                />
              )}

              {sidebarSelection.kind === 'inventory' && (
                <InventoryView
                  visible
                  data={inventoryData}
                  loading={loadingInventory}
                  isCached={inventoryIsCached}
                  platform={platform}
                  effectiveTheme={effectiveTheme}
                  clientDisplayNames={inventoryClientDisplayNames}
                  onRefresh={() => void refreshInventory()}
                  onReveal={(entryId) => void handleRevealInventoryItem(entryId)}
                  onCopyPath={handleCopyText}
                  onNotify={(message) => showToast(message, 4500)}
                  onPreviewCleanup={async (entryIds) => {
                    try {
                      return await core.previewInventoryCleanup(entryIds);
                    } catch (err) {
                      if (err instanceof CoreRpcError && (err.code === -32602 || err.code === -32006)) {
                        return null;
                      }
                      handleCoreError(err);
                      throw err;
                    }
                  }}
                  onExecuteCleanup={async (token) => {
                    try {
                      const res = await core.executeInventoryCleanup(token);
                      if (res.historyError) {
                        handleCoreError(new CoreRpcError(res.historyError));
                      }
                      if (res.result.trashedItems.length > 0 || res.historyRecord) {
                        void refreshHistory();
                        void refreshDiskCapacity();
                      }
                      return res;
                    } catch (err) {
                      if (err instanceof CoreRpcError && (err.code === -32602 || err.code === -32006)) {
                        return null;
                      }
                      handleCoreError(err);
                      throw err;
                    }
                  }}
                />
              )}

              {sidebarSelection.kind === 'devCache' && (
                <DevCacheView
                  snapshot={devCacheSnapshot}
                  loading={loadingDevCache}
                  error={devCacheError}
                  platform={platform}
                  onRescan={() => void loadDevCaches(true)}
                  onPreview={handlePreviewDevCache}
                  onExecute={handleExecuteDevCache}
                  onRevealPath={handleRevealDevCachePath}
                  onAddRepoRoot={handleAddDevCacheRepoRoot}
                />
              )}

              {sidebarSelection.kind === 'plugins' && (
                <PluginsView
                  visible
                  effectiveTheme={effectiveTheme}
                  hostPlatform={platform}
                  plugins={plugins}
                  builtInClients={builtInClients}
                  loadingPlugins={loadingPlugins}
                  registryResponse={registryResponse}
                  loadingRegistry={loadingRegistry}
                  registryError={registryError}
                  busyPluginId={busyPluginId}
                  onToggleEnabled={handleTogglePluginEnabled}
                  onReloadPlugins={handleReloadPlugins}
                  onRefreshRegistry={handleRefreshRegistry}
                  onInstallFromRegistry={handleInstallFromRegistry}
                  onImportLocal={handleImportLocalPlugin}
                  onRemovePlugin={handleRemovePlugin}
                  onRequestRescan={() => void handleStartScan()}
                />
              )}
            </div>
          </Suspense>
        </div>

        <BottomActionBar
          visible={showBottomActionBar}
          selection={showSafeOverview ? EMPTY_SELECTION : selectionSummary}
          isScanning={isScanning}
          isCleaning={isCleaning}
          lastCleanupResult={lastCleanupResult}
          celebrationKey={celebrationKey}
          celebration={resolveCelebration(themeDefinitionForKey(theme.resolved.key))}
          platform={platform}
          onClearSelection={() => void handleApplySelectionOp('clearAll')}
          onRequestTrash={() => {
            previewOriginRef.current = 'manual';
            void handleRequestTrash();
          }}
          onDismissResult={() => setLastCleanupResult(null)}
          onOpenHistory={() => setSidebarSelection({ kind: 'history' })}
        />
      </main>

      {/* 模态框经 Presence 先播放退出动画再卸载；退出期间用保留的数据继续显示原内容（需求 9.5、9.6）。 */}
      <Presence present={pendingRiskItem !== null}>
        {retainedRiskItem && (
          <RiskConfirmDialog
            item={retainedRiskItem}
            platform={platform}
            onCancel={() => setPendingRiskItem(null)}
            onConfirm={() => void handleConfirmRisk()}
          />
        )}
      </Presence>

      <Presence present={trashPreview !== null}>
        {retainedTrashPreview && (
          <TrashConfirmationModal
            preview={retainedTrashPreview}
            platform={platform}
            isExecuting={isCleaning}
            staleError={trashStaleError}
            onCancel={handleCancelTrashPreview}
            onConfirm={(ack) => void handleExecuteTrash(ack)}
            onRefreshPreview={() => void handleRequestTrash()}
          />
        )}
      </Presence>

      <Presence present={inspectedItem !== null}>
        {retainedInspectedItem && (
          <FullTitleModal
            item={retainedInspectedItem}
            platform={platform}
            onClose={() => setInspectedItem(null)}
            onCopyText={handleCopyText}
            onReveal={handleRevealItem}
          />
        )}
      </Presence>

      <Suspense fallback={null}>
        <Presence present={uninstallTargetClient !== null}>
          {retainedUninstallClient && (
            <UninstallDialog
              client={retainedUninstallClient}
              platform={platform}
              onPreview={(params) => core.previewUninstall(params)}
              onExecute={async (params) => {
                const res = await core.executeUninstall(params);
                if (typeof res.reportRevision === 'number') {
                  setReportRevision(res.reportRevision);
                }
                if (res.historyError) {
                  handleCoreError(new CoreRpcError(res.historyError));
                }
                if (scanId) {
                  void refreshReportSnapshot(scanId);
                }
                void refreshHistory();
                void refreshDiskCapacity();
                return res;
              }}
              onCopyText={handleCopyText}
              onClose={() => {
                setUninstallTargetClient(null);
              }}
            />
          )}
        </Presence>
      </Suspense>

      <Suspense fallback={null}>
        <Presence present={updatesEnabled && updateInfo !== null}>
          {updateInfo && (
            <UpdateModal
              info={updateInfo}
              isInstalling={isInstallingUpdate}
              onInstall={() => void handleInstallUpdate()}
              onClose={() => setUpdateInfo(null)}
            />
          )}
        </Presence>
      </Suspense>

      {/* Kiroween 季节邀请：状态机在 ThemeController 中，扫描/清理期间推迟（需求 7.10、7.14）。 */}
      <Presence present={theme.invitation === 'shown'}>
        <SeasonalInvitationDialog
          onAccept={(origin) => theme.acceptInvitation({ origin })}
          onDismiss={theme.dismissInvitation}
        />
      </Presence>
    </div>
  );
}
