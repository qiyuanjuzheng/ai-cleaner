import type { CoreTransport } from '../src/rpc/client';
import {
  CLIENT_VERSION,
  PROTOCOL_VERSION,
  type AppearanceMode,
  type CleanableItemDTO,
  type CleanupHistoryRecordDTO,
  type CleanupRecommendation,
  type ClientSummaryDTO,
  type CoreNotification,
  type DevCacheExecuteItemResultDTO,
  type DevCacheExecuteResultDTO,
  type DevCachePreviewItemDTO,
  type DevCachePreviewResultDTO,
  type DevCacheScanItemDTO,
  type DevCacheSnapshotDTO,
  type DiskCapacityDTO,
  type ExcludedItemRecordDTO,
  type FilterDTO,
  type HandshakeResult,
  type InventoryExecuteResponse,
  type InventoryListResponse,
  type InventoryPreviewResponse,
  type ItemGroupBy,
  type ItemGroupDTO,
  type ItemSortOrder,
  type ItemsQueryResponse,
  type LanguagePreference,
  type MenuActionId,
  type PlatformKind,
  type ProjectItemGroupDTO,
  type ProjectSpaceSummaryDTO,
  type ProjectSummaryDTO,
  type ReportSummaryDTO,
  type RepoRootDTO,
  type SafeBucketSummaryDTO,
  type ScanCategory,
  type ScanProgressClientDTO,
  type ScanStage,
  type ScopeDTO,
  type SelectionOp,
  type SelectionSummaryDTO,
  type SettingsDTO,
  type TrashExecuteResponse,
  type TrashPreviewResponse,
  type UninstallExecuteResponse,
  type UninstallPreviewResponse,
} from '../src/rpc/types';
import {
  createDemoBuiltInPacks,
  createDemoUninstallEntries,
  createInitialDemoItems,
  createInitialDevCacheItems,
  createInitialHistory,
  createInitialInventory,
  createInitialProjectSpaces,
  createInitialRepoRoots,
  DEMO_CLIENT_METAS,
} from './demoData';

const GB = 1024 * 1024 * 1024;
const RECOMMENDATIONS: readonly CleanupRecommendation[] = [
  'recommended',
  'reviewSuggested',
  'notRecommended',
];

function readInitialSettingsFromQuery(): SettingsDTO {
  let appearanceMode: AppearanceMode = 'system';
  let language: LanguagePreference = 'system';
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get('theme');
    if (theme === 'light' || theme === 'dark' || theme === 'system') {
      appearanceMode = theme;
    }
    const lang = params.get('lang');
    if (lang === 'en' || lang === 'zh-CN' || lang === 'ja' || lang === 'system') {
      language = lang;
    }
  }
  return {
    appearanceMode,
    themeId: 'default',
    seasonalPromptYear: new Date().getFullYear(),
    language,
    disabledBuiltInClientIds: [],
  };
}

export class DemoTransport implements CoreTransport {
  private notificationListeners = new Set<(n: CoreNotification) => void>();
  private menuListeners = new Set<(action: MenuActionId) => void>();

  private settings: SettingsDTO = readInitialSettingsFromQuery();
  private scanSeq = 0;
  private activeScanTimers: ReturnType<typeof setTimeout>[] = [];
  private reportRevision = 1;
  private selectionRevision = 1;

  private items: CleanableItemDTO[] = createInitialDemoItems();
  private devCacheItems: DevCacheScanItemDTO[] = createInitialDevCacheItems();
  private devCacheSnapshotId = 'demo-devcache-1';
  private inventory: InventoryListResponse = createInitialInventory();
  private history: CleanupHistoryRecordDTO[] = createInitialHistory();
  private excluded: ExcludedItemRecordDTO[] = [];
  private repoRoots: RepoRootDTO[] = createInitialRepoRoots();
  private protectedProjectIds = new Set<string>();
  private builtInPacks = createDemoBuiltInPacks();

  private pendingUninstallPlans = new Map<
    string,
    { clientId: string; clientName: string; includeUserData: boolean; includeCredentials: boolean }
  >();
  private pendingInventoryTokens = new Map<string, string[]>();

  onNotification(listener: (notification: CoreNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onMenuAction(listener: (action: MenuActionId) => void): () => void {
    this.menuListeners.add(listener);
    return () => this.menuListeners.delete(listener);
  }

  triggerMenuAction(action: MenuActionId): void {
    for (const listener of this.menuListeners) {
      listener(action);
    }
  }

  resetDemo(): void {
    this.items = createInitialDemoItems();
    this.devCacheItems = createInitialDevCacheItems();
    this.inventory = createInitialInventory();
    this.history = createInitialHistory();
    this.excluded = [];
    this.protectedProjectIds.clear();
    this.reportRevision += 1;
    this.selectionRevision += 1;
  }

  async revealScanItem(): Promise<void> {}
  async revealWorkspacePath(): Promise<void> {}
  async revealExcludedItem(): Promise<void> {}
  async revealInventoryItem(): Promise<void> {}
  async revealDevCacheItem(): Promise<void> {}
  async pickDirectory(): Promise<string | null> {
    return null;
  }
  async getHostPlatform(): Promise<PlatformKind> {
    return 'macos';
  }
  async setWindowScheme(): Promise<void> {}
  async setAppLocale(): Promise<void> {}

  private emit(notification: CoreNotification): void {
    for (const listener of this.notificationListeners) {
      listener(notification);
    }
  }

  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    switch (method) {
      case 'core.handshake':
        return this.handleHandshake() as T;
      case 'core.ping':
        return {} as T;
      case 'settings.get':
        return { ...this.settings } as T;
      case 'settings.set':
        return this.handleSetSettings(params) as T;
      case 'disk.capacity':
        return this.handleDiskCapacity() as T;
      case 'scan.start':
        return this.handleStartScan() as T;
      case 'scan.cancel':
        return this.handleCancelScan(params) as T;
      case 'report.summary':
        return this.buildReportSummary() as T;
      case 'clients.list':
        return { clients: this.buildClientSummaries() } as T;
      case 'items.query':
        return this.handleQueryItems(params) as T;
      case 'items.get':
        return this.handleGetItems(params) as T;
      case 'selection.apply':
        return this.handleApplySelection(params) as T;
      case 'selection.confirmRisk':
        return this.handleConfirmRisk(params) as T;
      case 'trash.preview':
        return this.handlePreviewTrash() as T;
      case 'trash.execute':
        return this.handleExecuteTrash() as T;
      case 'uninstall.preview':
        return this.handlePreviewUninstall(params) as T;
      case 'uninstall.execute':
        return this.handleExecuteUninstall(params) as T;
      case 'projectSpace.list':
        return { projects: this.buildProjectSpaces() } as T;
      case 'projectSpace.setProtection':
        return this.handleSetProjectSpaceProtection(params) as T;
      case 'projects.list':
        return { projects: this.buildProjects(params) } as T;
      case 'projects.sessions':
        return this.handleQueryProjectSessions(params) as T;
      case 'projects.setProtection':
        return this.handleSetProjectProtection(params) as T;
      case 'history.list':
        return { records: [...this.history] } as T;
      case 'history.delete':
        this.history = this.history.filter((r) => r.id !== params.id);
        return {} as T;
      case 'history.clear':
        this.history = [];
        return {} as T;
      case 'excluded.list':
        return {
          records: [...this.excluded],
          statuses: Object.fromEntries(this.excluded.map((r) => [r.id, true])),
        } as T;
      case 'excluded.add':
        return this.handleAddExcluded(params) as T;
      case 'excluded.addProject':
        return this.handleAddExcludedProject(params) as T;
      case 'excluded.restore':
        this.excluded = this.excluded.filter((r) => r.id !== params.id);
        return {} as T;
      case 'excluded.restoreAll':
        this.excluded = [];
        return {} as T;
      case 'repoRoots.list':
        return {
          roots: [...this.repoRoots],
          statuses: Object.fromEntries(this.repoRoots.map((r) => [r.id, true])),
        } as T;
      case 'repoRoots.validate':
        return { allowed: true } as T;
      case 'repoRoots.add': {
        const path = String(params.path ?? '/Users/demo/projects');
        const root: RepoRootDTO = {
          id: `root-${Date.now()}`,
          displayName: String(params.displayName ?? path.split('/').pop() ?? 'projects'),
          path,
          addedAt: new Date().toISOString(),
        };
        this.repoRoots = [...this.repoRoots, root];
        return { root } as T;
      }
      case 'repoRoots.remove':
        this.repoRoots = this.repoRoots.filter((r) => r.id !== params.id);
        return { roots: [...this.repoRoots] } as T;
      case 'plugins.list':
      case 'plugins.reload':
        return { plugins: [], builtInClients: [...this.builtInPacks] } as T;
      case 'plugins.setEnabled': {
        const id = String(params.id ?? '');
        const enabled = Boolean(params.enabled);
        this.builtInPacks = this.builtInPacks.map((p) => (p.id === id ? { ...p, enabled } : p));
        return { builtInClient: this.builtInPacks.find((p) => p.id === id) } as T;
      }
      case 'devCache.scan':
        return this.buildDevCacheSnapshot() as T;
      case 'devCache.preview':
        return this.handleDevCachePreview(params) as T;
      case 'devCache.execute':
        return this.handleDevCacheExecute(params) as T;
      case 'devCache.resolvePath': {
        const found = this.devCacheItems.find((i) => i.id === params.itemID);
        return { path: found?.cachePath ?? '/Users/demo/.cache' } as T;
      }
      case 'inventory.list':
        return structuredClone(this.inventory) as T;
      case 'inventory.preview':
        return this.handleInventoryPreview(params) as T;
      case 'inventory.execute':
        return this.handleInventoryExecute(params) as T;
      default:
        return {} as T;
    }
  }

  private handleHandshake(): HandshakeResult {
    return {
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: CLIENT_VERSION,
      platform: 'macos',
      capabilities: [
        'scan',
        'trash',
        'uninstall',
        'history',
        'excluded',
        'projectSpace',
        'devCache',
        'inventory',
        'plugins',
      ],
    };
  }

  private handleSetSettings(params: Record<string, unknown>): SettingsDTO {
    if (
      params.appearanceMode === 'light' ||
      params.appearanceMode === 'dark' ||
      params.appearanceMode === 'system'
    ) {
      this.settings = { ...this.settings, appearanceMode: params.appearanceMode };
    }
    if (params.themeId === 'default' || params.themeId === 'kiroween') {
      this.settings = { ...this.settings, themeId: params.themeId };
    }
    if (typeof params.seasonalPromptYear === 'number') {
      this.settings = { ...this.settings, seasonalPromptYear: params.seasonalPromptYear };
    }
    if (
      params.language === 'system' ||
      params.language === 'en' ||
      params.language === 'zh-CN' ||
      params.language === 'ja'
    ) {
      this.settings = { ...this.settings, language: params.language };
    }
    return { ...this.settings };
  }

  private handleDiskCapacity(): DiskCapacityDTO {
    return {
      total: Math.round(994.66 * GB),
      available: Math.round(284.4 * GB),
    };
  }

  private clearScanTimers(): void {
    for (const timer of this.activeScanTimers) {
      clearTimeout(timer);
    }
    this.activeScanTimers = [];
  }

  private handleCancelScan(params: Record<string, unknown>): Record<string, never> {
    this.clearScanTimers();
    const scanId = typeof params.scanId === 'string' ? params.scanId : `demo-scan-${this.scanSeq}`;
    this.emit({
      jsonrpc: '2.0',
      method: 'scan.completed',
      params: {
        scanId,
        status: 'cancelled',
        reportRevision: this.reportRevision,
        summary: null,
      },
    });
    return {};
  }

  private handleStartScan(): { scanId: string } {
    this.clearScanTimers();
    this.scanSeq += 1;
    const scanId = `demo-scan-${this.scanSeq}`;

    // On rescan after clearing everything, restore fresh sample items so users can play again
    if (this.items.every((i) => i.recommendation === 'notRecommended')) {
      this.items = createInitialDemoItems();
    } else {
      this.items = this.items.map((item) => ({ ...item, selected: false }));
    }
    this.reportRevision += 1;

    const summary = this.buildReportSummary();
    const clientSummaries = this.buildClientSummaries();
    const totalFiles = this.items.reduce((acc, item) => acc + item.fileCount, 0);

    const buildProgressClients = (measuredCount: number): ScanProgressClientDTO[] =>
      clientSummaries.map((client, idx) => {
        const measured = idx < measuredCount;
        return {
          id: client.id,
          name: client.name,
          symbolName: client.symbolName,
          accentToken: client.accentToken,
          kind: client.kind,
          state: measured ? 'measured' : 'detecting',
          cleanableBytes: measured ? client.totalSizeBytes : 0,
          itemCount: measured ? client.itemCount : 0,
          ...(measured ? { measuredSeq: idx + 1 } : {}),
        };
      });

    const steps: Array<{ delayMs: number; stage: ScanStage; measuredCount: number; ratio: number }> = [
      { delayMs: 80, stage: 'scanningClients', measuredCount: 0, ratio: 0.08 },
      { delayMs: 520, stage: 'scanningClients', measuredCount: 1, ratio: 0.22 },
      { delayMs: 980, stage: 'scanningClients', measuredCount: 2, ratio: 0.38 },
      { delayMs: 1450, stage: 'analyzingCacheFiles', measuredCount: 4, ratio: 0.62 },
      { delayMs: 1960, stage: 'analyzingCacheFiles', measuredCount: 5, ratio: 0.8 },
      { delayMs: 2480, stage: 'tallyingCleanableSpace', measuredCount: clientSummaries.length, ratio: 0.96 },
    ];

    for (const step of steps) {
      this.activeScanTimers.push(
        setTimeout(() => {
          const clients = buildProgressClients(step.measuredCount);
          const measuredBytes = clients.reduce((acc, c) => acc + c.cleanableBytes, 0);
          this.emit({
            jsonrpc: '2.0',
            method: 'scan.progress',
            params: {
              scanId,
              stage: step.stage,
              scannedFileCount: Math.round(totalFiles * step.ratio),
              cleanableBytes: measuredBytes,
              clients,
            },
          });
        }, step.delayMs)
      );
    }

    this.activeScanTimers.push(
      setTimeout(() => {
        this.activeScanTimers = [];
        this.emit({
          jsonrpc: '2.0',
          method: 'scan.completed',
          params: {
            scanId,
            status: 'completed',
            reportRevision: this.reportRevision,
            summary,
          },
        });
      }, 3000)
    );

    return { scanId };
  }

  private buildReportSummary(): ReportSummaryDTO {
    const recommended = this.items.filter((i) => i.recommendation === 'recommended');
    const review = this.items.filter((i) => i.recommendation === 'reviewSuggested');
    const protectedItems = this.items.filter((i) => i.recommendation === 'notRecommended');

    const sum = (list: readonly CleanableItemDTO[]) => list.reduce((acc, i) => acc + i.sizeBytes, 0);
    const recommendedSizeBytes = sum(recommended);
    const reviewSuggestedSizeBytes = sum(review);
    const protectedSizeBytes = sum(protectedItems);
    const totalSizeBytes = recommendedSizeBytes + reviewSuggestedSizeBytes;

    const bucketMap = new Map<ScanCategory, SafeBucketSummaryDTO>();
    for (const item of recommended) {
      const existing = bucketMap.get(item.category);
      if (existing) {
        existing.itemCount += 1;
        existing.totalBytes += item.sizeBytes;
        if (!existing.clientIds.includes(item.clientId)) existing.clientIds.push(item.clientId);
      } else {
        bucketMap.set(item.category, {
          category: item.category,
          itemCount: 1,
          totalBytes: item.sizeBytes,
          clientIds: [item.clientId],
        });
      }
    }

    const worktrees = this.items.filter((i) => i.isWorktree);
    const projectSpaces = this.buildProjectSpaces();

    return {
      scannedAt: new Date().toISOString(),
      totalBuiltInProfilesCount: 41,
      detectedBuiltInClientsCount: DEMO_CLIENT_METAS.filter((c) => c.kind === 'builtInClient').length,
      skippedProtectedCount: protectedItems.length,
      totalSizeBytes,
      recommendedSizeBytes,
      reviewSuggestedSizeBytes,
      protectedSizeBytes,
      totalDiskFootprintBytes: totalSizeBytes + protectedSizeBytes,
      totalItemCount: this.items.length,
      totalRecommendedCount: recommended.length,
      totalReviewSuggestedCount: review.length,
      totalProtectedItemCount: protectedItems.length,
      worktreeCount: worktrees.length,
      worktreeSizeBytes: sum(worktrees),
      projectSpaceCount: projectSpaces.length,
      projectSpaceSizeBytes: projectSpaces.reduce((acc, p) => acc + p.identifiedBytes, 0),
      safeBuckets: [...bucketMap.values()],
      preservedSessionCount: this.items.filter((i) => i.isSessionArtifact).length,
    };
  }

  private buildClientSummaries(): ClientSummaryDTO[] {
    return DEMO_CLIENT_METAS.map((meta) => {
      const clientItems = this.items.filter((i) => i.clientId === meta.id);
      const sumBy = (rec: CleanupRecommendation) =>
        clientItems.filter((i) => i.recommendation === rec).reduce((a, b) => a + b.sizeBytes, 0);
      const recBytes = sumBy('recommended');
      const revBytes = sumBy('reviewSuggested');
      const protBytes = sumBy('notRecommended');
      return {
        id: meta.id,
        name: meta.name,
        symbolName: meta.symbolName,
        accentToken: meta.accentToken,
        kind: meta.kind,
        itemCount: clientItems.length,
        totalSizeBytes: recBytes + revBytes,
        recommendedSizeBytes: recBytes,
        reviewSuggestedSizeBytes: revBytes,
        protectedSizeBytes: protBytes,
        install: { installed: meta.installed, running: meta.running },
      };
    }).filter((c) => c.itemCount > 0 || c.install?.installed);
  }

  private filterItems(scope?: ScopeDTO | null, filter?: FilterDTO | null): CleanableItemDTO[] {
    let list = [...this.items];

    if (scope) {
      if (scope.kind === 'client') {
        list = list.filter((i) => i.clientId === scope.clientId);
      } else if (scope.kind === 'worktrees') {
        list = list.filter((i) => i.isWorktree);
      } else if (scope.kind === 'projectSpace') {
        const projName = scope.projectId.replace(/^proj-/, '');
        list = list.filter((i) => i.sessionProjectName === projName);
      } else if (scope.kind === 'clientProjects') {
        const projName = scope.projectId.replace(/^proj-/, '');
        list = list.filter((i) => i.clientId === scope.clientId && i.sessionProjectName === projName);
      }
    }

    if (filter) {
      if (filter.category) {
        list = list.filter((i) => i.category === filter.category);
      }
      if (filter.recommendation) {
        list = list.filter((i) => i.recommendation === filter.recommendation);
      }
      if (filter.age && filter.age !== 'all') {
        const days = filter.age === 'olderThan7Days' ? 7 : filter.age === 'olderThan30Days' ? 30 : 90;
        const cutoff = Date.now() - days * 86400 * 1000;
        list = list.filter((i) => new Date(i.modifiedAt).getTime() <= cutoff);
      }
      if (filter.search && filter.search.trim()) {
        const q = filter.search.trim().toLowerCase();
        const ruleSet = new Set(filter.matchingRuleIds ?? []);
        const clientSet = new Set(filter.matchingClientIds ?? []);
        const catSet = new Set(filter.matchingCategories ?? []);
        list = list.filter(
          (i) =>
            i.preferredTitle.toLowerCase().includes(q) ||
            i.displayName.toLowerCase().includes(q) ||
            i.clientName.toLowerCase().includes(q) ||
            i.path.toLowerCase().includes(q) ||
            ruleSet.has(i.ruleId) ||
            clientSet.has(i.clientId) ||
            catSet.has(i.category)
        );
      }
    }

    return list;
  }

  private sortItems(list: CleanableItemDTO[], sort?: ItemSortOrder | null): CleanableItemDTO[] {
    const sorted = [...list];
    switch (sort) {
      case 'sizeAsc':
        return sorted.sort((a, b) => a.sizeBytes - b.sizeBytes);
      case 'modifiedDesc':
        return sorted.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
      case 'modifiedAsc':
        return sorted.sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt));
      case 'nameAsc':
        return sorted.sort((a, b) => a.preferredTitle.localeCompare(b.preferredTitle));
      case 'sizeDesc':
      default:
        return sorted.sort((a, b) => b.sizeBytes - a.sizeBytes);
    }
  }

  private handleQueryItems(params: Record<string, unknown>): ItemsQueryResponse {
    const scope = (params.scope as ScopeDTO | null | undefined) ?? null;
    const filter = (params.filter as FilterDTO | null | undefined) ?? null;
    const sort = (params.sort as ItemSortOrder | null | undefined) ?? 'sizeDesc';
    const groupBy = (params.groupBy as ItemGroupBy | null | undefined) ?? 'recommendation';
    const offset = typeof params.offset === 'number' ? params.offset : 0;
    const limit = typeof params.limit === 'number' ? params.limit : 200;

    const filtered = this.sortItems(this.filterItems(scope, filter), sort);

    const groups: ItemGroupDTO[] = RECOMMENDATIONS.map((rec) => {
      const bucket = filtered.filter((i) => i.recommendation === rec);
      const bulk = bucket.filter((i) => i.bulkSelectable);
      return {
        recommendation: rec,
        itemCount: bucket.length,
        totalBytes: bucket.reduce((a, b) => a + b.sizeBytes, 0),
        allBulkSelected: bulk.length > 0 && bulk.every((i) => i.selected),
      };
    }).filter((g) => g.itemCount > 0);

    let projectGroups: ProjectItemGroupDTO[] | undefined;
    if (groupBy === 'project') {
      const byProj = new Map<string, CleanableItemDTO[]>();
      for (const item of filtered) {
        const key = item.sessionProjectName ?? 'general';
        const arr = byProj.get(key) ?? [];
        arr.push(item);
        byProj.set(key, arr);
      }
      projectGroups = [...byProj.entries()].map(([name, bucket]) => {
        const projectId = `proj-${name}`;
        const bulk = bucket.filter((i) => i.bulkSelectable);
        return {
          projectId,
          name,
          workspacePath: `/Users/demo/workspace/${name}`,
          itemCount: bucket.length,
          totalBytes: bucket.reduce((a, b) => a + b.sizeBytes, 0),
          bulkSelectableCount: bulk.length,
          individualOnlyCount: bucket.length - bulk.length,
          allBulkSelected: bulk.length > 0 && bulk.every((i) => i.selected),
          selectedCount: bucket.filter((i) => i.selected).length,
          isProtected: this.protectedProjectIds.has(projectId),
        };
      });
    }

    return {
      reportRevision: this.reportRevision,
      total: filtered.length,
      groups,
      projectGroups,
      items: filtered.slice(offset, offset + limit).map((i) => ({ ...i })),
    };
  }

  private handleGetItems(params: Record<string, unknown>): { items: CleanableItemDTO[] } {
    const ids = new Set(Array.isArray(params.ids) ? (params.ids as string[]) : []);
    return { items: this.items.filter((i) => ids.has(i.id)).map((i) => ({ ...i })) };
  }

  private buildSelectionSummary(): SelectionSummaryDTO {
    const selected = this.items.filter((i) => i.selected);
    return {
      selectionRevision: this.selectionRevision,
      selectedCount: selected.length,
      selectedBytes: selected.reduce((acc, i) => acc + i.sizeBytes, 0),
      hasNotRecommended: selected.some((i) => i.recommendation === 'notRecommended'),
      hasReviewSuggested: selected.some((i) => i.recommendation === 'reviewSuggested'),
    };
  }

  private handleApplySelection(params: Record<string, unknown>): SelectionSummaryDTO {
    const op = params.op as SelectionOp;
    const scope = (params.scope as ScopeDTO | null | undefined) ?? null;
    const filter = (params.filter as FilterDTO | null | undefined) ?? null;
    const itemIds = new Set(Array.isArray(params.itemIds) ? (params.itemIds as string[]) : []);
    const recommendation = params.recommendation as 'recommended' | 'reviewSuggested' | undefined;
    const categories = Array.isArray(params.categories) ? new Set(params.categories as ScanCategory[]) : null;

    const visibleIds = new Set(this.filterItems(scope, filter).map((i) => i.id));

    for (const item of this.items) {
      switch (op) {
        case 'toggle':
          if (itemIds.has(item.id) && item.recommendation !== 'notRecommended') {
            item.selected = !item.selected;
          }
          break;
        case 'selectRecommendedInScope':
          if (visibleIds.has(item.id) && item.recommendation === 'recommended' && item.bulkSelectable) {
            item.selected = true;
          }
          break;
        case 'selectSafeBuckets':
          if (
            item.recommendation === 'recommended' &&
            item.bulkSelectable &&
            (!categories || categories.has(item.category))
          ) {
            item.selected = true;
          }
          break;
        case 'selectSection':
          if (visibleIds.has(item.id) && item.recommendation === recommendation && item.bulkSelectable) {
            item.selected = true;
          }
          break;
        case 'deselectSection':
          if (visibleIds.has(item.id) && item.recommendation === recommendation) {
            item.selected = false;
          }
          break;
        case 'toggleSection': {
          const sectionBulk = this.items.filter(
            (i) => visibleIds.has(i.id) && i.recommendation === recommendation && i.bulkSelectable
          );
          const next = !(sectionBulk.length > 0 && sectionBulk.every((i) => i.selected));
          if (visibleIds.has(item.id) && item.recommendation === recommendation && item.bulkSelectable) {
            item.selected = next;
          }
          break;
        }
        case 'selectAllVisible':
          if (visibleIds.has(item.id) && item.bulkSelectable) item.selected = true;
          break;
        case 'invertVisible':
          if (visibleIds.has(item.id) && item.bulkSelectable) item.selected = !item.selected;
          break;
        case 'clearVisible':
          if (visibleIds.has(item.id)) item.selected = false;
          break;
        case 'clearAll':
          item.selected = false;
          break;
        default:
          break;
      }
    }

    this.selectionRevision += 1;
    return this.buildSelectionSummary();
  }

  private handleConfirmRisk(params: Record<string, unknown>): SelectionSummaryDTO {
    const id = String(params.itemId ?? '');
    const target = this.items.find((i) => i.id === id);
    if (target) target.selected = true;
    this.selectionRevision += 1;
    return this.buildSelectionSummary();
  }

  private handlePreviewTrash(): TrashPreviewResponse {
    const selected = this.items.filter((i) => i.selected).map((i) => ({ ...i }));
    return {
      confirmationToken: `demo-trash-${Date.now()}`,
      totalBytes: selected.reduce((a, b) => a + b.sizeBytes, 0),
      hasNotRecommended: selected.some((i) => i.recommendation === 'notRecommended'),
      items: selected,
    };
  }

  private handleExecuteTrash(): TrashExecuteResponse {
    const selected = this.items.filter((i) => i.selected);
    const freedBytes = selected.reduce((a, b) => a + b.sizeBytes, 0);
    const now = new Date().toISOString();

    const selectedIds = new Set(selected.map((i) => i.id));
    this.items = this.items.filter((i) => !selectedIds.has(i.id));
    this.reportRevision += 1;
    this.selectionRevision += 1;

    const byClient = new Map<string, { clientID: string; clientName: string; freedBytes: number; itemCount: number }>();
    const byCat = new Map<ScanCategory, { category: ScanCategory; freedBytes: number; itemCount: number }>();

    for (const item of selected) {
      const c = byClient.get(item.clientId) ?? {
        clientID: item.clientId,
        clientName: item.clientName,
        freedBytes: 0,
        itemCount: 0,
      };
      c.freedBytes += item.sizeBytes;
      c.itemCount += 1;
      byClient.set(item.clientId, c);

      const cat = byCat.get(item.category) ?? { category: item.category, freedBytes: 0, itemCount: 0 };
      cat.freedBytes += item.sizeBytes;
      cat.itemCount += 1;
      byCat.set(item.category, cat);
    }

    const historyRecord: CleanupHistoryRecordDTO = {
      id: `hist-demo-${Date.now()}`,
      timestamp: now,
      freedBytes,
      trashedCount: selected.length,
      clientBreakdown: [...byClient.values()],
      categoryBreakdown: [...byCat.values()],
      sampleItemNames: selected.slice(0, 3).map((i) => i.preferredTitle),
      kind: 'cleanup',
    };
    this.history = [historyRecord, ...this.history];

    return {
      result: {
        trashedItems: selected.map((item) => ({
          item,
          resultingTrashPath: `/Users/demo/.Trash/${item.fileName}`,
          trashedBytes: item.sizeBytes,
        })),
        skippedProtectedItems: [],
        failedItems: [],
        trashedCount: selected.length,
        freedBytes,
        completedAt: now,
      },
      reportRevision: this.reportRevision,
      historyRecord,
    };
  }

  private handlePreviewUninstall(params: Record<string, unknown>): UninstallPreviewResponse {
    const clientId = String(params.clientId ?? 'claude-code');
    const includeUserData = Boolean(params.includeUserData);
    const includeCredentials = Boolean(params.includeCredentials);

    const { clientName, entries } = createDemoUninstallEntries(clientId);
    const activeEntries = entries.filter((entry) => {
      if (entry.tier === 'app' || entry.tier === 'residual') return true;
      if (entry.tier === 'userData') return includeUserData;
      if (entry.tier === 'credentials') return includeCredentials;
      return false;
    });

    const token = `demo-uninstall-${Date.now()}`;
    this.pendingUninstallPlans.set(token, {
      clientId,
      clientName,
      includeUserData,
      includeCredentials,
    });

    return {
      confirmationToken: token,
      plan: {
        clientId,
        clientName,
        includeUserData,
        includeCredentials,
        totalBytes: activeEntries.reduce((a, b) => a + b.sizeBytes, 0),
        isExecutable: activeEntries.length > 0,
        entries: activeEntries,
        skipped: [],
        blockers: [],
        warnings: includeCredentials
          ? ['已勾选凭据与登录态：卸载后需要重新登录。']
          : [],
      },
    };
  }

  private handleExecuteUninstall(params: Record<string, unknown>): UninstallExecuteResponse {
    const token = String(params.confirmationToken ?? '');
    const meta = this.pendingUninstallPlans.get(token) ?? {
      clientId: 'claude-code',
      clientName: 'Claude Code',
      includeUserData: false,
      includeCredentials: false,
    };
    this.pendingUninstallPlans.delete(token);

    const { entries } = createDemoUninstallEntries(meta.clientId);
    const executed = entries.filter(
      (e) =>
        e.tier === 'app' ||
        e.tier === 'residual' ||
        (e.tier === 'userData' && meta.includeUserData) ||
        (e.tier === 'credentials' && meta.includeCredentials)
    );
    const freedBytes = executed.reduce((a, b) => a + b.sizeBytes, 0);
    const now = new Date().toISOString();

    const historyRecord: CleanupHistoryRecordDTO = {
      id: `hist-uninstall-${Date.now()}`,
      timestamp: now,
      freedBytes,
      trashedCount: executed.length,
      clientBreakdown: [
        { clientID: meta.clientId, clientName: meta.clientName, freedBytes, itemCount: executed.length },
      ],
      categoryBreakdown: [{ category: 'cache', freedBytes, itemCount: executed.length }],
      sampleItemNames: executed.slice(0, 3).map((e) => e.displayName),
      kind: 'uninstall',
    };
    this.history = [historyRecord, ...this.history];

    return {
      result: {
        clientId: meta.clientId,
        clientName: meta.clientName,
        trashed: executed
          .filter((e) => !e.isPackage)
          .map((entry) => ({
            entry,
            resultingTrashPath: `/Users/demo/.Trash/${entry.id}`,
            trashedBytes: entry.sizeBytes,
          })),
        packageOutcomes: executed
          .filter((e) => e.isPackage)
          .map((entry) => ({
            entry,
            commandLine: entry.commandLine ?? '',
            success: true,
            message: 'Demo mode: package uninstall simulated cleanly.',
          })),
        skipped: [],
        failed: [],
        freedBytes,
        hasFailures: false,
        completedAt: now,
      },
      reportRevision: this.reportRevision,
      historyRecord,
    };
  }

  private buildProjectSpaces(): ProjectSpaceSummaryDTO[] {
    return createInitialProjectSpaces().map((p) => {
      const isProtected = this.protectedProjectIds.has(p.projectId);
      return {
        ...p,
        isProjectProtected: isProtected,
        protection: isProtected ? 'full' : 'none',
      };
    });
  }

  private buildProjects(params: Record<string, unknown>): ProjectSummaryDTO[] {
    const clientId = typeof params.clientId === 'string' ? params.clientId : null;
    const spaces = this.buildProjectSpaces();
    return spaces
      .filter((s) => !clientId || (s.clientIds ?? []).includes(clientId))
      .map((s) => ({
        projectId: s.projectId,
        name: s.name,
        sessionCount: s.itemCount ?? 1,
        sizeBytes: s.identifiedBytes,
        isProtected: s.isProjectProtected,
        workspacePath: s.workspacePath,
      }));
  }

  private handleQueryProjectSessions(params: Record<string, unknown>): ItemsQueryResponse {
    const projectId = String(params.projectId ?? '');
    return this.handleQueryItems({
      ...params,
      scope: { kind: 'projectSpace', projectId },
    });
  }

  private handleSetProjectSpaceProtection(params: Record<string, unknown>) {
    const projectId = String(params.projectId ?? '');
    const enabled = Boolean(params.enabled);
    if (enabled) this.protectedProjectIds.add(projectId);
    else this.protectedProjectIds.delete(projectId);
    this.reportRevision += 1;
    return {
      reportRevision: this.reportRevision,
      selection: this.buildSelectionSummary(),
    };
  }

  private handleSetProjectProtection(params: Record<string, unknown>): { isProtected: boolean } {
    const projectId = String(params.projectId ?? '');
    const enabled = Boolean(params.enabled);
    if (enabled) this.protectedProjectIds.add(projectId);
    else this.protectedProjectIds.delete(projectId);
    return { isProtected: enabled };
  }

  private handleAddExcluded(params: Record<string, unknown>) {
    const id = String(params.itemId ?? '');
    const target = this.items.find((i) => i.id === id);
    const record: ExcludedItemRecordDTO = {
      id: `excl-${Date.now()}`,
      normalizedPath: target?.path ?? '/Users/demo/excluded',
      displayName: target?.preferredTitle ?? 'Excluded Item',
      clientID: target?.clientId ?? 'claude-code',
      clientName: target?.clientName ?? 'Claude Code',
      category: target?.category ?? 'cache',
      isDirectory: target?.isDirectory ?? true,
      excludedAt: new Date().toISOString(),
    };
    this.excluded = [record, ...this.excluded];
    this.items = this.items.filter((i) => i.id !== id);
    this.reportRevision += 1;
    return { record, reportRevision: this.reportRevision };
  }

  private handleAddExcludedProject(params: Record<string, unknown>) {
    const projectId = String(params.projectId ?? 'proj-ai-cleaner');
    const clientId = String(params.clientId ?? 'cursor');
    this.protectedProjectIds.add(projectId);
    const record: ExcludedItemRecordDTO = {
      id: `excl-proj-${Date.now()}`,
      normalizedPath: `/Users/demo/workspace/${projectId.replace(/^proj-/, '')}`,
      displayName: projectId.replace(/^proj-/, ''),
      clientID: clientId,
      clientName: clientId,
      category: 'sessions',
      isDirectory: true,
      excludedAt: new Date().toISOString(),
      isProject: true,
    };
    this.excluded = [record, ...this.excluded];
    this.reportRevision += 1;
    return {
      record,
      reportRevision: this.reportRevision,
      selection: this.buildSelectionSummary(),
    };
  }

  private buildDevCacheSnapshot(): DevCacheSnapshotDTO {
    const readyTrashBytes = this.devCacheItems
      .filter((i) => i.status === 'ready' && i.actionKind === 'trashDirectory')
      .reduce((a, b) => a + b.sizeBytes, 0);
    const readyPruneTotalBytes = this.devCacheItems
      .filter((i) => i.status === 'ready' && i.actionKind === 'cliPrune')
      .reduce((a, b) => a + b.sizeBytes, 0);

    return {
      snapshotID: this.devCacheSnapshotId,
      scannedAt: new Date().toISOString(),
      items: this.devCacheItems.map((i) => ({ ...i })),
      totalBytes: this.devCacheItems.reduce((a, b) => a + b.sizeBytes, 0),
      readyTrashBytes,
      readyPruneTotalBytes,
      configuredRepoRootCount: this.repoRoots.length,
    };
  }

  private handleDevCachePreview(params: Record<string, unknown>): DevCachePreviewResultDTO {
    const ids = new Set(Array.isArray(params.itemIDs) ? (params.itemIDs as string[]) : []);
    const selected = this.devCacheItems.filter((i) => ids.has(i.id));
    const executableItems: DevCachePreviewItemDTO[] = selected.map((i) => ({
      ...i,
      blocked: false,
    }));
    return {
      snapshotID: this.devCacheSnapshotId,
      executableItems,
      blockedItems: [],
      trashBytes: executableItems
        .filter((i) => i.actionKind === 'trashDirectory')
        .reduce((a, b) => a + b.sizeBytes, 0),
      pruneTotalBytes: executableItems
        .filter((i) => i.actionKind === 'cliPrune')
        .reduce((a, b) => a + b.sizeBytes, 0),
    };
  }

  private handleDevCacheExecute(params: Record<string, unknown>): DevCacheExecuteResultDTO {
    const ids = new Set(Array.isArray(params.itemIDs) ? (params.itemIDs as string[]) : []);
    const results: DevCacheExecuteItemResultDTO[] = [];
    let totalFreedBytes = 0;

    this.devCacheItems = this.devCacheItems.map((item) => {
      if (!ids.has(item.id)) return item;
      totalFreedBytes += item.sizeBytes;
      results.push({
        id: item.id,
        toolID: item.toolID,
        toolName: item.toolName,
        projectName: item.projectName,
        actionKind: item.actionKind,
        status: 'succeeded',
        beforeBytes: item.sizeBytes,
        afterBytes: 0,
        freedBytes: item.sizeBytes,
      });
      return { ...item, sizeBytes: 0, status: 'empty' };
    });

    return {
      snapshotID: this.devCacheSnapshotId,
      results,
      totalFreedBytes,
      succeededCount: results.length,
      blockedCount: 0,
      failedCount: 0,
      snapshot: this.buildDevCacheSnapshot(),
    };
  }

  private handleInventoryPreview(params: Record<string, unknown>): InventoryPreviewResponse {
    const entryIds = Array.isArray(params.entryIds) ? (params.entryIds as string[]) : [];
    const idSet = new Set(entryIds);
    const removals: InventoryPreviewResponse['plan']['removals'] = [];

    for (const entity of this.inventory.skillEntities) {
      if (idSet.has(entity.entryId)) {
        removals.push({
          entryId: entity.entryId,
          groupId: 'grp-code-review',
          path: entity.path,
          kind: 'duplicateCopy',
          bytes: entity.sizeBytes,
        });
      }
    }
    for (const mount of this.inventory.unlinkedMounts) {
      if (idSet.has(mount.entryId)) {
        removals.push({
          entryId: mount.entryId,
          groupId: 'dangling',
          path: mount.path,
          kind: 'danglingMount',
          bytes: 0,
        });
      }
    }

    const token = `demo-inv-${Date.now()}`;
    this.pendingInventoryTokens.set(token, entryIds);

    return {
      token,
      revision: this.inventory.revision,
      plan: {
        groups: [],
        removals,
        skipped: [],
      },
      totalBytes: removals.reduce((a, b) => a + b.bytes, 0),
    };
  }

  private handleInventoryExecute(params: Record<string, unknown>): InventoryExecuteResponse {
    const token = String(params.token ?? '');
    const idSet = new Set(this.pendingInventoryTokens.get(token) ?? []);
    this.pendingInventoryTokens.delete(token);

    let freedBytes = 0;
    this.inventory = {
      ...this.inventory,
      revision: this.inventory.revision + 1,
      skillEntities: this.inventory.skillEntities.filter((e) => {
        if (idSet.has(e.entryId)) {
          freedBytes += e.sizeBytes;
          return false;
        }
        return true;
      }),
      unlinkedMounts: this.inventory.unlinkedMounts.filter((m) => !idSet.has(m.entryId)),
      groups: this.inventory.groups.map((g) => ({
        ...g,
        entityIds: g.entityIds.filter((id) => !idSet.has(id)),
        removableEntityIds: g.removableEntityIds.filter((id) => !idSet.has(id)),
        reclaimableBytes: g.removableEntityIds.every((id) => idSet.has(id)) ? 0 : g.reclaimableBytes,
      })),
    };

    return {
      result: {
        trashedItems: [],
        skippedProtectedItems: [],
        failedItems: [],
        trashedCount: idSet.size,
        freedBytes,
        completedAt: new Date().toISOString(),
      },
    };
  }
}
