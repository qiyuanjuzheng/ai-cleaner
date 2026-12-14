import { lazy, Suspense, type MutableRefObject, type ReactNode } from 'react';
import type { AppExtensionPage, AppSelection } from '../appExtensions';
import type { I18nContextValue } from '../i18n';
import type { CheckupDomainId } from '../lib/checkupSummary';
import type { PluginRegistryEntry, RegistryFetchResponse } from '../lib/pluginHost';
import type { ThemeKey } from '../lib/themes';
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

export interface AppDetailScanSlice {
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
  showSafeOverview: boolean;
  overviewModeSwitch: ReactNode;
  enabledSafeCategories: Set<ScanCategory>;
  isScanning: boolean;
  isCleaning: boolean;
  scanProgress: ScanProgressNotification | null;
  filter: FilterDTO;
  searchInput: string;
  sortOrder: ItemSortOrder;
  groupsSessionsByProject: boolean;
  groups: ItemGroupDTO[];
  projectGroups: ProjectItemGroupDTO[] | undefined;
  totalItems: number;
  pageItems: ReadonlyMap<number, ItemPage>;
  onSwitchToDetails: () => void;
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
  onInspectFullTitle: (item: CleanableItemDTO) => void;
}

export interface AppDetailWorkspaceSlice {
  repoRoots: RepoRootDTO[];
  repoRootStatuses: Record<string, boolean>;
  projectSpaceClientDisplayNames: Record<string, string>;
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
  onOpenAllWorktrees: () => void;
  onToggleProjectSpaceItem: (item: CleanableItemDTO, projectId: string) => Promise<void>;
  onToggleProjectSpaceSessions: (sessions: CleanableItemDTO[], selectAll: boolean) => Promise<void>;
  onToggleProjectSpaceProtection: (projectId: string, nextProtected: boolean) => Promise<void>;
  onAddRepoRoot: (path: string) => Promise<void>;
  onRemoveRepoRoot: (id: string) => Promise<void>;
  onToggleWorktreeItem: (item: CleanableItemDTO) => void;
}

export interface AppDetailHistorySlice {
  records: CleanupHistoryRecordDTO[];
  onDeleteRecord: (id: string) => Promise<void>;
  onClearAll: () => Promise<void>;
}

export interface AppDetailExcludedSlice {
  records: ExcludedItemRecordDTO[];
  statuses: Record<string, boolean>;
  onRestore: (id: string) => Promise<void>;
  onRestoreAll: () => Promise<void>;
  onReveal: (rec: ExcludedItemRecordDTO) => void;
}

export interface AppDetailInventorySlice {
  data: InventoryListResponse | null;
  isCached: boolean;
  loading: boolean;
  error: string | null;
  clientDisplayNames: Record<string, string>;
  onRefresh: () => void;
  onReveal: (entryId: string) => void;
  onPreviewCleanup: (entryIds: string[]) => Promise<InventoryPreviewResponse | null>;
  onExecuteCleanup: (token: string) => Promise<InventoryExecuteResponse | null>;
}

export interface AppDetailDevCacheSlice {
  snapshot: DevCacheSnapshotDTO | null;
  loading: boolean;
  error: string | null;
  onRescan: () => void;
  onPreview: (snapshotID: string, itemIDs: string[]) => Promise<DevCachePreviewResultDTO | null>;
  onExecute: (snapshotID: string, itemIDs: string[]) => Promise<DevCacheExecuteResultDTO | null>;
  onRevealPath: (snapshotID: string, itemID: string) => Promise<void>;
  onAddRepoRoot: () => Promise<void>;
  onAddRepoRootPath: (path: string) => Promise<void>;
  onRemoveRepoRoot: (id: string) => Promise<void>;
}

export interface AppDetailPluginsSlice {
  plugins: InstalledPluginDTO[];
  builtInClients: BuiltInClientPackDTO[];
  loadingPlugins: boolean;
  registryResponse: RegistryFetchResponse | null;
  loadingRegistry: boolean;
  registryError: unknown;
  busyPluginId: string | null;
  onToggleEnabled: (id: string, enabled: boolean) => Promise<void>;
  onReloadPlugins: () => Promise<void>;
  onRefreshRegistry: (force: boolean) => Promise<void>;
  onInstallFromRegistry: (entry: PluginRegistryEntry) => Promise<void>;
  onImportLocal: (mode: 'directory' | 'file') => Promise<boolean | void>;
  onRemovePlugin: (pluginId: string) => Promise<void>;
}

export interface AppDetailViewsProps {
  core: CoreClient;
  t: I18nContextValue['t'];
  viewKey: string;
  viewportKey: string;
  sidebarSelection: AppSelection;
  onSelectSidebar: (next: AppSelection) => void;
  ExtensionPage?: AppExtensionPage['Component'];
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  themeKey: ThemeKey;
  onCopyPath: (text: string) => void;
  onNotify: (message: string) => void;
  onCoreError: (err: unknown) => void;
  scan: AppDetailScanSlice;
  workspace: AppDetailWorkspaceSlice;
  history: AppDetailHistorySlice;
  excluded: AppDetailExcludedSlice;
  inventory: AppDetailInventorySlice;
  devCache: AppDetailDevCacheSlice;
  plugins: AppDetailPluginsSlice;
}

export function AppDetailViews({
  core,
  t,
  viewKey,
  viewportKey,
  sidebarSelection,
  onSelectSidebar,
  ExtensionPage,
  platform,
  effectiveTheme,
  themeKey,
  onCopyPath,
  onNotify,
  onCoreError,
  scan,
  workspace,
  history,
  excluded,
  inventory,
  devCache,
  plugins,
}: AppDetailViewsProps) {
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
        {scan.showSafeOverview && scan.reportSummary && (
          <SafeCleanView
            reportSummary={scan.reportSummary}
            clients={scan.clients}
            enabledCategories={scan.enabledSafeCategories}
            isScanning={scan.isScanning}
            isCleaning={scan.isCleaning}
            platform={platform}
            effectiveTheme={effectiveTheme}
            onToggleCategory={scan.onToggleSafeCategory}
            onStartSafeClean={scan.onStartSafeClean}
            onInspectBucket={scan.onInspectBucket}
            onInspectReviewSuggested={scan.onInspectReviewSuggested}
            onSwitchToDetails={scan.onSwitchToDetails}
            onRescan={scan.onStartScan}
            devCacheSnapshot={devCache.snapshot}
            loadingDevCache={devCache.loading}
            devCacheError={devCache.error}
            inventorySnapshot={inventory.data}
            loadingInventory={inventory.loading}
            inventoryError={inventory.error}
            onOpenCheckupDomain={scan.onOpenCheckupDomain}
            onRetryCheckupDomain={scan.onRetryCheckupDomain}
          />
        )}
        {(sidebarSelection.kind === 'allClients' || sidebarSelection.kind === 'client') && !scan.showSafeOverview && (
          <ItemListView
            visible
            selection={sidebarSelection}
            reportSummary={scan.reportSummary}
            activeClient={scan.activeClient}
            scopeStats={scan.scopeStats}
            isScanning={scan.isScanning}
            isCleaning={scan.isCleaning}
            scanProgress={scan.scanProgress}
            excludedCount={excluded.records.length}
            filter={scan.filter}
            searchInput={scan.searchInput}
            sortOrder={scan.sortOrder}
            groupsSessionsByProject={scan.groupsSessionsByProject}
            groups={scan.groups}
            projectGroups={scan.projectGroups}
            total={scan.totalItems}
            pageItems={scan.pageItems}
            selectionRevision={scan.selectionRevision}
            platform={platform}
            effectiveTheme={effectiveTheme}
            themeKey={themeKey}
            viewportKey={viewportKey}
            overviewModeSwitch={scan.overviewModeSwitch}
            onStartScan={scan.onStartScan}
            onCancelScan={scan.onCancelScan}
            onOpenExcluded={scan.onOpenExcluded}
            onOpenClientProjects={scan.onOpenClientProjects}
            onRequestUninstall={scan.onRequestUninstall}
            onSelectRecommendedInScope={scan.onSelectRecommendedInScope}
            onSelectAllVisible={scan.onSelectAllVisible}
            onInvertVisible={scan.onInvertVisible}
            onChangeFilter={scan.onChangeFilter}
            onChangeSearchInput={scan.onChangeSearchInput}
            onChangeSortOrder={scan.onChangeSortOrder}
            onChangeGroupsSessionsByProject={scan.onChangeGroupsSessionsByProject}
            onResetFilters={scan.onResetFilters}
            onRequestPage={scan.onRequestPage}
            onToggleItem={scan.onToggleItem}
            onToggleSection={scan.onToggleSection}
            onToggleProjectGroup={scan.onToggleProjectGroup}
            onExcludeProjectGroup={scan.onExcludeProjectGroup}
            onExcludeItem={scan.onExcludeItem}
            onRevealItem={scan.onRevealItem}
            onRevealWorkspace={scan.onRevealWorkspace}
            onCopyPath={onCopyPath}
            onInspectFullTitle={scan.onInspectFullTitle}
          />
        )}

        {sidebarSelection.kind === 'projectSpace' && (
          <ProjectSpaceView
            visible
            core={core}
            scanId={scan.scanId}
            reportRevision={scan.reportRevision}
            selectionRevision={scan.selectionRevision}
            isScanning={scan.isScanning}
            isCleaning={scan.isCleaning}
            platform={platform}
            effectiveTheme={effectiveTheme}
            initialClientId={sidebarSelection.clientId ?? null}
            clientDisplayNames={workspace.projectSpaceClientDisplayNames}
            onClientFilterChange={(nextClientId) => {
              if (!nextClientId && sidebarSelection.clientId) {
                onSelectSidebar({ kind: 'projectSpace' });
              }
            }}
            cacheRef={workspace.projectSpacesCacheRef}
            onOpenAllWorktrees={workspace.onOpenAllWorktrees}
            onStartScan={scan.onStartScan}
            onToggleItem={workspace.onToggleProjectSpaceItem}
            onToggleSessionBatch={workspace.onToggleProjectSpaceSessions}
            onToggleProtection={workspace.onToggleProjectSpaceProtection}
            onInspectFullTitle={scan.onInspectFullTitle}
            onRevealItem={scan.onRevealItem}
            onScanNotFound={onCoreError}
            onError={onCoreError}
          />
        )}

        {sidebarSelection.kind === 'worktrees' && (
          <WorktreesView
            visible
            core={core}
            scanId={scan.scanId}
            reportRevision={scan.reportRevision}
            selectionRevision={scan.selectionRevision}
            isScanning={scan.isScanning}
            isCleaning={scan.isCleaning}
            platform={platform}
            effectiveTheme={effectiveTheme}
            cacheRef={workspace.worktreesCacheRef}
            repoRoots={workspace.repoRoots}
            repoRootStatuses={workspace.repoRootStatuses}
            onAddRepoRoot={workspace.onAddRepoRoot}
            onRemoveRepoRoot={workspace.onRemoveRepoRoot}
            onPickDirectory={(title) => core.transport.pickDirectory(title)}
            onToggleItem={workspace.onToggleWorktreeItem}
            onRevealItem={scan.onRevealItem}
            onStartScan={scan.onStartScan}
            onBackToProjectSpace={() => onSelectSidebar({ kind: 'projectSpace' })}
            onScanNotFound={onCoreError}
            onError={onCoreError}
          />
        )}

        {sidebarSelection.kind === 'history' && (
          <CleanupHistoryView
            visible
            records={history.records}
            platform={platform}
            effectiveTheme={effectiveTheme}
            onDeleteRecord={history.onDeleteRecord}
            onClearAll={history.onClearAll}
          />
        )}

        {sidebarSelection.kind === 'excluded' && (
          <ExcludedItemsView
            visible
            records={excluded.records}
            statuses={excluded.statuses}
            platform={platform}
            effectiveTheme={effectiveTheme}
            onRestore={excluded.onRestore}
            onRestoreAll={excluded.onRestoreAll}
            onReveal={excluded.onReveal}
            onCopyPath={onCopyPath}
          />
        )}

        {sidebarSelection.kind === 'inventory' && (
          <InventoryView
            visible
            data={inventory.data}
            loading={inventory.loading}
            isCached={inventory.isCached}
            platform={platform}
            effectiveTheme={effectiveTheme}
            clientDisplayNames={inventory.clientDisplayNames}
            onRefresh={inventory.onRefresh}
            onReveal={inventory.onReveal}
            onCopyPath={onCopyPath}
            onNotify={onNotify}
            onPreviewCleanup={inventory.onPreviewCleanup}
            onExecuteCleanup={inventory.onExecuteCleanup}
          />
        )}

        {sidebarSelection.kind === 'devCache' && (
          <DevCacheView
            snapshot={devCache.snapshot}
            loading={devCache.loading}
            error={devCache.error}
            platform={platform}
            onRescan={devCache.onRescan}
            onPreview={devCache.onPreview}
            onExecute={devCache.onExecute}
            onRevealPath={devCache.onRevealPath}
            onAddRepoRoot={devCache.onAddRepoRoot}
            repoRoots={workspace.repoRoots}
            repoRootStatuses={workspace.repoRootStatuses}
            onAddRepoRootPath={devCache.onAddRepoRootPath}
            onRemoveRepoRoot={devCache.onRemoveRepoRoot}
            onPickDirectory={(title) => core.transport.pickDirectory(title)}
          />
        )}

        {sidebarSelection.kind === 'plugins' && (
          <PluginsView
            visible
            effectiveTheme={effectiveTheme}
            hostPlatform={platform}
            plugins={plugins.plugins}
            builtInClients={plugins.builtInClients}
            loadingPlugins={plugins.loadingPlugins}
            registryResponse={plugins.registryResponse}
            loadingRegistry={plugins.loadingRegistry}
            registryError={plugins.registryError}
            busyPluginId={plugins.busyPluginId}
            onToggleEnabled={plugins.onToggleEnabled}
            onReloadPlugins={plugins.onReloadPlugins}
            onRefreshRegistry={plugins.onRefreshRegistry}
            onInstallFromRegistry={plugins.onInstallFromRegistry}
            onImportLocal={plugins.onImportLocal}
            onRemovePlugin={plugins.onRemovePlugin}
            onRequestRescan={scan.onStartScan}
          />
        )}
      </div>
    </Suspense>
  );
}
