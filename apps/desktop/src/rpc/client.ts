import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  CleanableItemDTO,
  ClientSummaryDTO,
  CleanupHistoryRecordDTO,
  CoreNotification,
  DevCacheExecuteResultDTO,
  DevCachePreviewResultDTO,
  DevCacheSnapshotDTO,
  DiskCapacityDTO,
  ExcludedItemRecordDTO,
  ExcludedListResponse,
  ExcludedProjectResponse,
  FilterDTO,
  HandshakeResult,
  InventoryExecuteResponse,
  InventoryListResponse,
  InventoryPreviewResponse,
  ItemGroupBy,
  ItemSortOrder,
  ItemsQueryResponse,
  LanguagePreference,
  LocalizedMessageDTO,
  MenuActionId,
  NormalizedSettingsDTO,
  PlatformKind,
  PluginSetEnabledResponse,
  PluginsListResponse,
  ProjectSpaceSummaryDTO,
  ProjectSummaryDTO,
  RepoRootDTO,
  RepoRootsListResponse,
  RepoRootValidateResponse,
  ReportSummaryDTO,
  ResolvedLocale,
  RpcErrorPayload,
  ScanCategory,
  ScopeDTO,
  SelectionOp,
  SelectionSummaryDTO,
  SettingsDTO,
  SettingsPatch,
  TrashExecuteResponse,
  TrashPreviewResponse,
  UninstallExecuteResponse,
  UninstallPreviewResponse,
} from './types';
import { CLIENT_VERSION, PROTOCOL_VERSION } from './types';
import { normalizeLanguagePreference } from '../i18n/locales';
import { normalizeThemeId } from '../lib/themeState';

export class CoreRpcError extends Error {
  readonly code: number;
  readonly errorName?: string;
  readonly reason?: string;
  readonly localizedMessage?: LocalizedMessageDTO;

  constructor(payload: RpcErrorPayload) {
    super(payload.data?.reason || payload.message);
    this.name = 'CoreRpcError';
    this.code = payload.code;
    this.errorName = payload.data?.name;
    this.reason = payload.data?.reason;
    this.localizedMessage = payload.data?.localizedMessage;
  }
}

export class ScanNotFoundError extends Error {
  constructor(readonly scanId: string, cause: CoreRpcError) {
    super(cause.message, { cause });
    this.name = 'ScanNotFoundError';
  }
}

export interface CoreTransport {
  request<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  onNotification(listener: (notification: CoreNotification) => void): () => void;
  onMenuAction(listener: (action: MenuActionId) => void): () => void;
  revealScanItem(scanId: string, itemId: string): Promise<void>;
  /** 打开核心 DTO（项目分组等）携带的工作区目录（AICL-69）。 */
  revealWorkspacePath(path: string): Promise<void>;
  revealExcludedItem(recordId: string): Promise<void>;
  revealInventoryItem(entryId: string): Promise<void>;
  revealDevCacheItem?(snapshotID: string, itemID: string): Promise<void>;
  pickDirectory(title?: string): Promise<string | null>;
  getHostPlatform(): Promise<PlatformKind>;
  /** 读取宿主包版本（如 `2.0.0`），便于 Windows 等无原生「关于」菜单的平台展示版本。 */
  getAppVersion?(): Promise<string>;
  /** 固定原生窗口明暗，使 macOS 毛玻璃材质与应用主题一致。 */
  setWindowScheme?(scheme: 'light' | 'dark'): Promise<void>;
  /** 同步原生应用菜单语言，无需重启即可生效。 */
  setAppLocale?(locale: ResolvedLocale): Promise<void>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

function normalizeRpcError(err: unknown): CoreRpcError {
  if (err instanceof CoreRpcError) {
    return err;
  }
  if (typeof err === 'object' && err !== null && 'code' in err && 'message' in err) {
    const candidate = err as { code: unknown; message: unknown; params?: Record<string, string | number>; data?: RpcErrorPayload['data'] };
    if (typeof candidate.code === 'number') {
      return new CoreRpcError(err as RpcErrorPayload);
    }
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return new CoreRpcError({
        code: -32099,
        message: candidate.message,
        data: {
          name: 'HOST_ERROR',
          reason: candidate.message,
          localizedMessage: {
            key: candidate.code,
            params: candidate.params,
          },
        },
      });
    }
  }
  return new CoreRpcError({
    code: -32603,
    message: typeof err === 'string' ? err : err instanceof Error ? err.message : 'Unknown core error',
  });
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

class TauriCoreTransport implements CoreTransport {
  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    try {
      return await invoke<T>('core_request', { method, params });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  onNotification(listener: (notification: CoreNotification) => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<CoreNotification>('core://notification', (event) => {
      listener(event.payload);
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }

  onMenuAction(listener: (action: MenuActionId) => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listen<{ action: MenuActionId }>('menu://action', (event) => {
      if (event.payload?.action) {
        listener(event.payload.action);
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }

  async revealScanItem(scanId: string, itemId: string): Promise<void> {
    try {
      await invoke('reveal_scan_item', { scanId, itemId });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async revealWorkspacePath(path: string): Promise<void> {
    try {
      await invoke('reveal_workspace_path', { path });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async revealExcludedItem(recordId: string): Promise<void> {
    try {
      await invoke('reveal_excluded_item', { recordId });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async revealInventoryItem(entryId: string): Promise<void> {
    try {
      await invoke('reveal_inventory_item', { entryId });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async revealDevCacheItem(snapshotID: string, itemID: string): Promise<void> {
    try {
      await invoke('reveal_dev_cache_item', { snapshotId: snapshotID, itemId: itemID });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async pickDirectory(title?: string): Promise<string | null> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      ...(title ? { title } : {}),
    });
    return typeof selected === 'string' ? selected : null;
  }

  async getHostPlatform(): Promise<PlatformKind> {
    return invoke<PlatformKind>('host_platform');
  }

  async getAppVersion(): Promise<string> {
    return invoke<string>('host_app_version');
  }

  async setWindowScheme(scheme: 'light' | 'dark'): Promise<void> {
    await invoke('set_window_scheme', { scheme });
  }

  async setAppLocale(locale: ResolvedLocale): Promise<void> {
    await invoke('set_app_locale', { locale });
  }
}

export function createDefaultTransport(): CoreTransport {
  return new TauriCoreTransport();
}

export class CoreClient {
  readonly transport: CoreTransport;

  constructor(transport: CoreTransport = createDefaultTransport()) {
    this.transport = transport;
  }

  private handshakePromise: Promise<HandshakeResult> | null = null;

  /**
   * 每个 CoreClient 默认共享单次握手结果：启动序列（`bootTheme`）与 App 的启动加载
   * 共用同一个结果，避免启动失败时重复发两次握手；如需在故障恢复后重试，传入 `forceRetry = true`
   * 或先调用 `resetHandshake()`。
   */
  handshake(forceRetry = false): Promise<HandshakeResult> {
    if (forceRetry) {
      this.handshakePromise = null;
    }
    if (!this.handshakePromise) {
      this.handshakePromise = this.transport.request<HandshakeResult>('core.handshake', {
        protocolVersion: PROTOCOL_VERSION,
        clientVersion: CLIENT_VERSION,
        locale: typeof navigator !== 'undefined' ? navigator.language || 'zh-Hans' : 'zh-Hans',
      });
    }
    return this.handshakePromise;
  }

  resetHandshake(): void {
    this.handshakePromise = null;
  }

  /** 同步原生窗口明暗（macOS 毛玻璃）。失败时忽略，下一次应用主题会重新同步。从不抛出。 */
  async syncWindowScheme(scheme: 'light' | 'dark'): Promise<void> {
    try {
      await this.transport.setWindowScheme?.(scheme);
    } catch (err) {
      console.debug('[theme] 同步原生窗口明暗失败，已忽略', err);
    }
  }

  /** 同步原生应用菜单语言。失败时忽略，不影响前端即时切换。从不抛出。 */
  async syncAppLocale(locale: ResolvedLocale): Promise<void> {
    try {
      await this.transport.setAppLocale?.(locale);
    } catch (err) {
      console.debug('[i18n] 同步原生应用菜单语言失败，已忽略', err);
    }
  }
  ping(): Promise<Record<string, never>> {
    return this.transport.request('core.ping', {});
  }

  startScan(): Promise<{ scanId: string }> {
    return this.transport.request('scan.start', {});
  }

  cancelScan(scanId: string): Promise<Record<string, never>> {
    return this.transport.request('scan.cancel', { scanId });
  }

  private async withScan<T>(scanId: string, request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (err) {
      if (err instanceof CoreRpcError && err.code === -32002) {
        throw new ScanNotFoundError(scanId, err);
      }
      throw err;
    }
  }

  private requestForScan<T>(method: string, params: { scanId: string } & Record<string, unknown>): Promise<T> {
    return this.withScan(params.scanId, this.transport.request<T>(method, params));
  }

  revealScanItem(scanId: string, itemId: string): Promise<void> {
    return this.withScan(scanId, this.transport.revealScanItem(scanId, itemId));
  }

  /** 打开工作区目录（无扫描上下文，直接走传输层）。 */
  revealWorkspacePath(path: string): Promise<void> {
    return this.transport.revealWorkspacePath(path);
  }

  getReportSummary(scanId: string): Promise<ReportSummaryDTO> {
    return this.requestForScan('report.summary', { scanId });
  }

  listClients(scanId: string): Promise<{ clients: ClientSummaryDTO[] }> {
    return this.requestForScan('clients.list', { scanId });
  }

  queryItems(params: {
    scanId: string;
    scope?: ScopeDTO | null;
    filter?: FilterDTO | null;
    sort?: ItemSortOrder | null;
    groupBy?: ItemGroupBy | null;
    offset?: number;
    limit?: number;
  }): Promise<ItemsQueryResponse> {
    return this.requestForScan('items.query', params);
  }

  getItems(scanId: string, ids: string[]): Promise<{ items: CleanableItemDTO[] }> {
    return this.requestForScan('items.get', { scanId, ids });
  }

  applySelection(params: {
    scanId: string;
    op: SelectionOp;
    scope?: ScopeDTO | null;
    filter?: FilterDTO | null;
    itemIds?: string[];
    recommendation?: 'recommended' | 'reviewSuggested';
    projectId?: string;
    categories?: ScanCategory[];
  }): Promise<SelectionSummaryDTO> {
    return this.requestForScan('selection.apply', params);
  }

  confirmRisk(scanId: string, itemId: string): Promise<SelectionSummaryDTO> {
    return this.requestForScan('selection.confirmRisk', { scanId, itemId });
  }

  previewTrash(scanId: string): Promise<TrashPreviewResponse> {
    return this.requestForScan('trash.preview', { scanId });
  }

  executeTrash(params: {
    scanId: string;
    confirmationToken: string;
    acknowledgedNotRecommendedRisk: boolean;
  }): Promise<TrashExecuteResponse> {
    return this.requestForScan('trash.execute', params);
  }

  previewUninstall(params: {
    clientId: string;
    includeUserData: boolean;
    includeCredentials: boolean;
  }): Promise<UninstallPreviewResponse> {
    return this.transport.request('uninstall.preview', params);
  }

  executeUninstall(params: {
    confirmationToken: string;
    acknowledgedDataLoss: boolean;
  }): Promise<UninstallExecuteResponse> {
    return this.transport.request('uninstall.execute', params);
  }

  listHistory(): Promise<{ records: CleanupHistoryRecordDTO[] }> {
    return this.transport.request('history.list', {});
  }

  deleteHistory(id: string): Promise<Record<string, never>> {
    return this.transport.request('history.delete', { id });
  }

  clearHistory(): Promise<Record<string, never>> {
    return this.transport.request('history.clear', {});
  }

  listExcluded(): Promise<ExcludedListResponse> {
    return this.transport.request('excluded.list', {});
  }

  addExcluded(scanId: string, itemId: string): Promise<{ record: ExcludedItemRecordDTO; reportRevision: number }> {
    return this.requestForScan('excluded.add', { scanId, itemId });
  }

  addExcludedProject(scanId: string, clientId: string, projectId: string): Promise<ExcludedProjectResponse> {
    return this.requestForScan('excluded.addProject', { scanId, clientId, projectId });
  }

  restoreExcluded(id: string): Promise<Record<string, never>> {
    return this.transport.request('excluded.restore', { id });
  }

  restoreAllExcluded(): Promise<Record<string, never>> {
    return this.transport.request('excluded.restoreAll', {});
  }

  listRepoRoots(): Promise<RepoRootsListResponse> {
    return this.transport.request('repoRoots.list', {});
  }

  validateRepoRoot(path: string): Promise<RepoRootValidateResponse> {
    return this.transport.request('repoRoots.validate', { path });
  }

  addRepoRoot(params: { path: string; displayName?: string }): Promise<{ root: RepoRootDTO }> {
    return this.transport.request('repoRoots.add', params);
  }

  removeRepoRoot(id: string): Promise<{ roots: RepoRootDTO[] }> {
    return this.transport.request('repoRoots.remove', { id });
  }

  listProjects(params: {
    scanId: string;
    clientId?: string;
    includeAllClients?: boolean;
  }): Promise<{ projects: ProjectSummaryDTO[] }> {
    return this.requestForScan('projects.list', params);
  }

  queryProjectSessions(params: {
    scanId: string;
    projectId: string;
    clientId?: string | null;
    filter?: FilterDTO | null;
    sort?: ItemSortOrder | null;
    offset?: number;
    limit?: number;
  }): Promise<ItemsQueryResponse> {
    return this.requestForScan('projects.sessions', params);
  }

  listProjectSpaces(scanId: string): Promise<{ projects: ProjectSpaceSummaryDTO[] }> {
    return this.requestForScan('projectSpace.list', { scanId });
  }

  setProjectSpaceProtection(
    scanId: string, projectId: string, enabled: boolean,
  ): Promise<{ reportRevision: number; selection: SelectionSummaryDTO }> {
    return this.requestForScan('projectSpace.setProtection', { scanId, projectId, enabled });
  }

  setProjectProtection(projectId: string, enabled: boolean): Promise<{ isProtected: boolean }> {
    return this.transport.request('projects.setProtection', { projectId, enabled });
  }

  getDiskCapacity(): Promise<DiskCapacityDTO> {
    return this.transport.request('disk.capacity', {});
  }

  async getSettings(): Promise<NormalizedSettingsDTO> {
    const dto = await this.transport.request<SettingsDTO>('settings.get', {});
    return normalizeSettings(dto);
  }

  async setSettings(patch: SettingsPatch): Promise<NormalizedSettingsDTO> {
    const dto = await this.transport.request<SettingsDTO>('settings.set', { ...patch });
    return normalizeSettings(dto);
  }

  listPlugins(): Promise<PluginsListResponse> {
    return this.transport.request('plugins.list', {});
  }

  setPluginEnabled(id: string, enabled: boolean): Promise<PluginSetEnabledResponse> {
    return this.transport.request('plugins.setEnabled', { id, enabled });
  }

  reloadPlugins(): Promise<PluginsListResponse> {
    return this.transport.request('plugins.reload', {});
  }

  listInventory(): Promise<InventoryListResponse> {
    return this.transport.request('inventory.list', {});
  }

  previewInventoryCleanup(entryIds: string[]): Promise<InventoryPreviewResponse> {
    return this.transport.request<InventoryPreviewResponse>('inventory.preview', { entryIds });
  }

  executeInventoryCleanup(token: string): Promise<InventoryExecuteResponse> {
    return this.transport.request<InventoryExecuteResponse>('inventory.execute', { token });
  }

  revealInventoryItem(entryId: string): Promise<void> {
    return this.transport.revealInventoryItem(entryId);
  }

  scanDevCaches(forceRefresh?: boolean): Promise<DevCacheSnapshotDTO> {
    const params = forceRefresh === undefined ? {} : { forceRefresh };
    return this.transport.request<DevCacheSnapshotDTO>('devCache.scan', params);
  }

  previewDevCacheCleanup(snapshotID: string, itemIDs: string[]): Promise<DevCachePreviewResultDTO> {
    return this.transport.request<DevCachePreviewResultDTO>('devCache.preview', { snapshotID, itemIDs });
  }

  executeDevCacheCleanup(snapshotID: string, itemIDs: string[]): Promise<DevCacheExecuteResultDTO> {
    return this.transport.request<DevCacheExecuteResultDTO>('devCache.execute', { snapshotID, itemIDs });
  }

  resolveDevCachePath(snapshotID: string, itemID: string): Promise<{ path: string }> {
    return this.transport.request<{ path: string }>('devCache.resolvePath', { snapshotID, itemID });
  }

  async revealDevCacheItem(snapshotID: string, itemID: string): Promise<void> {
    if (this.transport.revealDevCacheItem) {
      await this.transport.revealDevCacheItem(snapshotID, itemID);
      return;
    }
    await this.resolveDevCachePath(snapshotID, itemID);
  }
}

/** 缺失或未知的 `themeId` 规范化为 `'default'`；`seasonalPromptYear` 非数字时为 `null`；`language` 规范化为 `'system'`。 */
export function normalizeSettings(dto: SettingsDTO): NormalizedSettingsDTO {
  const themeId = normalizeThemeId(dto.themeId);
  const year = dto.seasonalPromptYear;
  const seasonalPromptYear = typeof year === 'number' && Number.isFinite(year) ? year : null;
  const language: LanguagePreference = normalizeLanguagePreference(dto.language);
  return { ...dto, themeId, seasonalPromptYear, language };
}
