import { lazy, Suspense, type MutableRefObject, type ReactNode } from 'react';
import type { AppExtensionPage, AppSelection } from '../appExtensions';
import type { I18nContextValue } from '../i18n';
import type { CheckupDomainId } from '../lib/checkupSummary';
import type { ThemeKey } from '../lib/themes';
import type { PluginRegistryEntry, RegistryFetchResponse } from '../lib/pluginHost';
import type { ItemPage } from '../lib/virtualRows';
import { CoreClient } from '../rpc/client';
import type {
  BuiltInClientPackDTO,
  CleanableItemDTO,
  CleanupHistoryRecordDTO,
  ClientSummaryDTO,
  DevCacheExecuteResultDTO,
  DevCachePreviewResultDTO,
  DevCacheSnapshotDTO,
  ExcludedItemRecordDTO,
  FilterDTO,
  InstalledPluginDTO,
  InventoryExecuteResponse,
  InventoryListResponse,
  InventoryPreviewResponse,
  ItemGroupDTO,
  ItemSortOrder,
  PlatformKind,
  ProjectItemGroupDTO,
  ProjectSpaceSummaryDTO,
  RepoRootDTO,
  ReportSummaryDTO,
  ScanCategory,
  ScanProgressNotification,
} from '../rpc/types';
import { ItemListView } from '../views/ItemListView';
import { SafeCleanView } from '../views/SafeCleanView';

const CleanupHistoryView = lazy(() =>
  import('../views/CleanupHistoryView').then((module) => ({ default: module.CleanupHistoryView })),
);
const DevCacheView = lazy(() =>
  import('../views/DevCacheView').then((module) => ({ default: module.DevCacheView })),
);
const ExcludedItemsView = lazy(() =>
  import('../views/ExcludedItemsView').then((module) => ({ default: module.ExcludedItemsView })),
);
const InventoryView = lazy(() =>
  import('../views/InventoryView').then((module) => ({ default: module.InventoryView })),
);
const PluginsView = lazy(() =>
  import('../views/PluginsView').then((module) => ({ default: module.PluginsView })),
);
const ProjectSpaceView = lazy(() =>
  import('../views/ProjectSpaceView').then((module) => ({ default: module.ProjectSpaceView })),
);
const WorktreesView = lazy(() =>
  import('../views/WorktreesView').then((module) => ({ default: module.WorktreesView })),
);

export interface AppDetailViewsProps {
  core: CoreClient;
  t: I18nContextValue['t'];
  viewKey: string;
  viewportKey: string;
  sidebarSelection: AppSelection;
  onSelectSidebar: (next: AppSelection) => void;
  ExtensionPage?: AppExtensionPage['Component'];
  showSafeOverview: boolean;
  overviewModeSwitch: ReactNode;
  onSwitchToDetails: () => void;
  scanId: string | null;
  reportRevision: number;
  selectionRevision: number;
  reportSummary: ReportSummaryDTO | null;
  clients: ClientSummaryDTO[];
  activeClient: ClientSummaryDTO | null;
  scopeStats: {
    recommendedBytes: number;
    recommendedCount: number;
    reviewBytes: number;
    reviewCount: number;
    protectedBytes: number;
    protectedCount: number;
  };
  enabledSafeCategories: Set<ScanCategory>;
  isScanning: boolean;
  isCleaning: boolean;
  scanProgress: ScanProgressNotification | null;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  themeKey: ThemeKey;
  filter: FilterDTO;
  searchInput: string;
  sortOrder: ItemSortOrder;
  groupsSessionsByProject: boolean;
  groups: ItemGroupDTO[];
  projectGroups: ProjectItemGroupDTO[] | undefined;
  totalItems: number;
  pageItems: ReadonlyMap<number, ItemPage>;
  historyRecords: CleanupHistoryRecordDTO[];
  excludedRecords: ExcludedItemRecordDTO[];
  excludedStatuses: Record<string, boolean>;
  repoRoots: RepoRootDTO[];
  repoRootStatuses: Record<string, boolean>;
  projectSpacesCacheRef: MutableRefObject<{
    scanKey: string;
    projects: ProjectSpaceSummaryDTO[];
    filter: string;
    search: string;
  } | null>;
  worktreesCacheRef: MutableRefObject<{
    scanKey: string;
    selectionRevision: number;
    items: CleanableItemDTO[];
  } | null>;
  inventoryData: InventoryListResponse | null;
  inventoryIsCached: boolean;
  loadingInventory: boolean;
  inventoryError: string | null;
  inventoryClientDisplayNames: Record<string, string>;
  projectSpaceClientDisplayNames: Record<string, string>;
  devCacheSnapshot: DevCacheSnapshotDTO | null;
  loadingDevCache: boolean;
  devCacheError: string | null;
  plugins: InstalledPluginDTO[];
  builtInClients: BuiltInClientPackDTO[];
  loadingPlugins: boolean;
  registryResponse: RegistryFetchResponse | null;
  loadingRegistry: boolean;
  registryError: unknown;
  busyPluginId: string | null;
  onToggleSafeCategory: (category: ScanCategory) => void;
  onStartSafeClean: () => void;
  onInspectBucket: (category: ScanCategory) => void;
  onInspectReviewSuggested: () => void;
  onStartScan: () => void;
  onCancelScan: () => void;
  onOpenCheckupDomain: (domain: CheckupDomainId) => void;
  onRetryCheckupDomain: (domain: CheckupDomainId) => void;
  onOpenExcluded: () => void;
  onOpenClientProjects: (clientId: string) => void;
  onRequestUninstall: (client: ClientSummaryDTO) => void;
  onSelectRecommendedInScope: () => void;
  onSelectAllVisible: () => void;
  onInvertVisible: () => void;
  onChangeFilter: (patch: Partial<FilterDTO>) => void;
  onChangeSearchInput: (value: string) => void;
  onChangeSortOrder: (sort: ItemSortOrder) => void;
  onChangeGroupsSessionsByProject: (grouped: boolean) => void;
  onResetFilters: () => void;
  onRequestPage: (pageIndex: number, hasCurrentItems: boolean) => void;
  onToggleItem: (item: CleanableItemDTO) => void;
  onToggleSection: (rec: 'recommended' | 'reviewSuggested') => void;
  onToggleProjectGroup: (projectId: string) => void;
  onExcludeProjectGroup?: (projectId: string, name: string) => Promise<void>;
  onExcludeItem: (item: CleanableItemDTO) => void;
  onRevealItem: (item: CleanableItemDTO) => void;
  onRevealWorkspace: (workspacePath: string) => void;
  onCopyPath: (text: string) => void;
  onInspectFullTitle: (item: CleanableItemDTO) => void;
  onOpenAllWorktrees: () => void;
  onToggleProjectSpaceItem: (item: CleanableItemDTO, projectId: string) => Promise<void>;
  onToggleProjectSpaceSessions: (sessions: CleanableItemDTO[], selectAll: boolean) => Promise<void>;
  onToggleProjectSpaceProtection: (projectId: string, nextProtected: boolean) => Promise<void>;
  onAddRepoRoot: (path: string) => Promise<void>;
  onRemoveRepoRoot: (id: string) => Promise<void>;
  onToggleWorktreeItem: (item: CleanableItemDTO) => void;
  onDeleteHistoryRecord: (id: string) => Promise<void>;
  onClearHistory: () => Promise<void>;
  onRestoreExcluded: (id: string) => Promise<void>;
  onRestoreAllExcluded: () => Promise<void>;
  onRevealExcluded: (rec: ExcludedItemRecordDTO) => void;
  onRefreshInventory: () => void;
  onRevealInventoryItem: (entryId: string) => void;
  onNotify: (message: string) => void;
  onPreviewInventoryCleanup: (entryIds: string[]) => Promise<InventoryPreviewResponse | null>;
  onExecuteInventoryCleanup: (token: string) => Promise<InventoryExecuteResponse | null>;
  onRescanDevCache: () => void;
  onPreviewDevCache: (snapshotID: string, itemIDs: string[]) => Promise<DevCachePreviewResultDTO | null>;
  onExecuteDevCache: (snapshotID: string, itemIDs: string[]) => Promise<DevCacheExecuteResultDTO | null>;
  onRevealDevCachePath: (snapshotID: string, itemID: string) => Promise<void>;
  onAddDevCacheRepoRoot: () => Promise<void>;
  onAddDevCacheRepoRootPath: (path: string) => Promise<void>;
  onRemoveDevCacheRepoRoot: (id: string) => Promise<void>;
  onTogglePluginEnabled: (id: string, enabled: boolean) => Promise<void>;
  onReloadPlugins: () => Promise<void>;
  onRefreshRegistry: (force: boolean) => Promise<void>;
  onInstallFromRegistry: (entry: PluginRegistryEntry) => Promise<void>;
  onImportLocalPlugin: (mode: 'directory' | 'file') => Promise<boolean | void>;
  onRemovePlugin: (pluginId: string) => Promise<void>;
  onCoreError: (err: unknown) => void;
}

export function AppDetailViews(props: AppDetailViewsProps) {
  const {
    core,
    t,
    viewKey,
    viewportKey,
    sidebarSelection,
    onSelectSidebar,
    ExtensionPage,
    showSafeOverview,
    overviewModeSwitch,
    onSwitchToDetails,
    scanId,
    reportRevision,
    selectionRevision,
    reportSummary,
    clients,
    activeClient,
    scopeStats,
    enabledSafeCategories,
    isScanning,
    isCleaning,
    scanProgress,
    platform,
    effectiveTheme,
    themeKey,
    filter,
    searchInput,
    sortOrder,
    groupsSessionsByProject,
    groups,
    projectGroups,
    totalItems,
    pageItems,
    historyRecords,
    excludedRecords,
    excludedStatuses,
    repoRoots,
    repoRootStatuses,
    projectSpacesCacheRef,
    worktreesCacheRef,
    inventoryData,
    inventoryIsCached,
    loadingInventory,
    inventoryError,
    inventoryClientDisplayNames,
    projectSpaceClientDisplayNames,
    devCacheSnapshot,
    loadingDevCache,
    devCacheError,
    plugins,
    builtInClients,
    loadingPlugins,
    registryResponse,
    loadingRegistry,
    registryError,
    busyPluginId,
  } = props;

  return (
    <Suspense
      fallback={
        <div className="detail-view">
          <div className="hero-center-stage" role="status">{t('common.loading')}</div>
        </div>
      }
    >
      <div key={viewKey} className="detail-view motion-view-enter" data-view={sidebarSelection.kind} data-testid="detail-view">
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
            onToggleCategory={props.onToggleSafeCategory}
            onStartSafeClean={props.onStartSafeClean}
            onInspectBucket={props.onInspectBucket}
            onInspectReviewSuggested={props.onInspectReviewSuggested}
            onSwitchToDetails={onSwitchToDetails}
            onRescan={props.onStartScan}
            devCacheSnapshot={devCacheSnapshot}
            loadingDevCache={loadingDevCache}
            devCacheError={devCacheError}
            inventorySnapshot={inventoryData}
            loadingInventory={loadingInventory}
            inventoryError={inventoryError}
            onOpenCheckupDomain={props.onOpenCheckupDomain}
            onRetryCheckupDomain={props.onRetryCheckupDomain}
          />
        )}
        {(sidebarSelection.kind === 'allClients' || sidebarSelection.kind === 'client') && !showSafeOverview && (
          <ItemListView
            visible
            selection={sidebarSelection}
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
            themeKey={themeKey}
            viewportKey={viewportKey}
            overviewModeSwitch={overviewModeSwitch}
            onStartScan={props.onStartScan}
            onCancelScan={props.onCancelScan}
            onOpenExcluded={props.onOpenExcluded}
            onOpenClientProjects={props.onOpenClientProjects}
            onRequestUninstall={props.onRequestUninstall}
            onSelectRecommendedInScope={props.onSelectRecommendedInScope}
            onSelectAllVisible={props.onSelectAllVisible}
            onInvertVisible={props.onInvertVisible}
            onChangeFilter={props.onChangeFilter}
            onChangeSearchInput={props.onChangeSearchInput}
            onChangeSortOrder={props.onChangeSortOrder}
            onChangeGroupsSessionsByProject={props.onChangeGroupsSessionsByProject}
            onResetFilters={props.onResetFilters}
            onRequestPage={props.onRequestPage}
            onToggleItem={props.onToggleItem}
            onToggleSection={props.onToggleSection}
            onToggleProjectGroup={props.onToggleProjectGroup}
            onExcludeProjectGroup={props.onExcludeProjectGroup}
            onExcludeItem={props.onExcludeItem}
            onRevealItem={props.onRevealItem}
            onRevealWorkspace={props.onRevealWorkspace}
            onCopyPath={props.onCopyPath}
            onInspectFullTitle={props.onInspectFullTitle}
          />
        )}

        {sidebarSelection.kind === 'projectSpace' && (
          <ProjectSpaceView
            visible
            core={core}
            scanId={scanId}
            reportRevision={reportRevision}
            selectionRevision={selectionRevision}
            isScanning={isScanning}
            isCleaning={isCleaning}
            platform={platform}
            effectiveTheme={effectiveTheme}
            initialClientId={sidebarSelection.clientId ?? null}
            clientDisplayNames={projectSpaceClientDisplayNames}
            onClientFilterChange={(nextClientId) => {
              if (!nextClientId && sidebarSelection.clientId) {
                onSelectSidebar({ kind: 'projectSpace' });
              }
            }}
            cacheRef={projectSpacesCacheRef}
            onOpenAllWorktrees={props.onOpenAllWorktrees}
            onStartScan={props.onStartScan}
            onToggleItem={props.onToggleProjectSpaceItem}
            onToggleSessionBatch={props.onToggleProjectSpaceSessions}
            onToggleProtection={props.onToggleProjectSpaceProtection}
            onInspectFullTitle={props.onInspectFullTitle}
            onRevealItem={props.onRevealItem}
            onScanNotFound={props.onCoreError}
            onError={props.onCoreError}
          />
        )}

        {sidebarSelection.kind === 'worktrees' && (
          <WorktreesView
            visible
            core={core}
            scanId={scanId}
            reportRevision={reportRevision}
            selectionRevision={selectionRevision}
            isScanning={isScanning}
            isCleaning={isCleaning}
            platform={platform}
            effectiveTheme={effectiveTheme}
            cacheRef={worktreesCacheRef}
            repoRoots={repoRoots}
            repoRootStatuses={repoRootStatuses}
            onAddRepoRoot={props.onAddRepoRoot}
            onRemoveRepoRoot={props.onRemoveRepoRoot}
            onPickDirectory={(title) => core.transport.pickDirectory(title)}
            onToggleItem={props.onToggleWorktreeItem}
            onRevealItem={props.onRevealItem}
            onStartScan={props.onStartScan}
            onBackToProjectSpace={() => onSelectSidebar({ kind: 'projectSpace' })}
            onScanNotFound={props.onCoreError}
            onError={props.onCoreError}
          />
        )}

        {sidebarSelection.kind === 'history' && (
          <CleanupHistoryView
            visible
            records={historyRecords}
            platform={platform}
            effectiveTheme={effectiveTheme}
            onDeleteRecord={props.onDeleteHistoryRecord}
            onClearAll={props.onClearHistory}
          />
        )}

        {sidebarSelection.kind === 'excluded' && (
          <ExcludedItemsView
            visible
            records={excludedRecords}
            statuses={excludedStatuses}
            platform={platform}
            effectiveTheme={effectiveTheme}
            onRestore={props.onRestoreExcluded}
            onRestoreAll={props.onRestoreAllExcluded}
            onReveal={props.onRevealExcluded}
            onCopyPath={props.onCopyPath}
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
            onRefresh={props.onRefreshInventory}
            onReveal={props.onRevealInventoryItem}
            onCopyPath={props.onCopyPath}
            onNotify={props.onNotify}
            onPreviewCleanup={props.onPreviewInventoryCleanup}
            onExecuteCleanup={props.onExecuteInventoryCleanup}
          />
        )}

        {sidebarSelection.kind === 'devCache' && (
          <DevCacheView
            snapshot={devCacheSnapshot}
            loading={loadingDevCache}
            error={devCacheError}
            platform={platform}
            onRescan={props.onRescanDevCache}
            onPreview={props.onPreviewDevCache}
            onExecute={props.onExecuteDevCache}
            onRevealPath={props.onRevealDevCachePath}
            onAddRepoRoot={props.onAddDevCacheRepoRoot}
            repoRoots={repoRoots}
            repoRootStatuses={repoRootStatuses}
            onAddRepoRootPath={props.onAddDevCacheRepoRootPath}
            onRemoveRepoRoot={props.onRemoveDevCacheRepoRoot}
            onPickDirectory={(title) => core.transport.pickDirectory(title)}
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
            onToggleEnabled={props.onTogglePluginEnabled}
            onReloadPlugins={props.onReloadPlugins}
            onRefreshRegistry={props.onRefreshRegistry}
            onInstallFromRegistry={props.onInstallFromRegistry}
            onImportLocal={props.onImportLocalPlugin}
            onRemovePlugin={props.onRemovePlugin}
            onRequestRescan={props.onStartScan}
          />
        )}
      </div>
    </Suspense>
  );
}
