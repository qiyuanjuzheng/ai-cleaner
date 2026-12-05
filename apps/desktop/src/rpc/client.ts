import type {
  CleanableItemDTO,
  ClientSummaryDTO,
  CleanupHistoryRecordDTO,
  CoreNotification,
  CustomDirValidateResponse,
  CustomScanDirectoryDTO,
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
  ScanTargetMode,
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
  revealExcludedItem(recordId: string): Promise<void>;
  revealInventoryItem(entryId: string): Promise<void>;
  pickDirectory(title?: string): Promise<string | null>;
  getHostPlatform(): Promise<PlatformKind>;
  /** 固定原生窗口明暗，使 macOS 毛玻璃材质与应用主题一致。 */
  setWindowScheme?(scheme: 'light' | 'dark'): Promise<void>;
  /** 同步原生应用菜单语言，无需重启即可生效。 */
  setAppLocale?(locale: ResolvedLocale): Promise<void>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __AI_CLEANER_TRANSPORT__?: CoreTransport;
    __AI_CLEANER_BRIDGE_URL__?: string;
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
    message: typeof err === 'string' ? err : err instanceof Error ? err.message : '未知核心错误',
  });
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

function detectBrowserPlatform(): PlatformKind {
  if (typeof navigator === 'undefined') return 'macos';
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
  if (ua.includes('win')) return 'windows';
  if (ua.includes('linux')) return 'linux';
  return 'macos';
}

class TauriCoreTransport implements CoreTransport {
  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      return await invoke<T>('core_request', { method, params });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  onNotification(listener: (notification: CoreNotification) => void): () => void {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const fn = await listen<CoreNotification>('core://notification', (event) => {
        listener(event.payload);
      });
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
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const fn = await listen<{ action: MenuActionId }>('menu://action', (event) => {
        if (event.payload?.action) {
          listener(event.payload.action);
        }
      });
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
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      await invoke('reveal_scan_item', { scanId, itemId });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async revealExcludedItem(recordId: string): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      await invoke('reveal_excluded_item', { recordId });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async revealInventoryItem(entryId: string): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      await invoke('reveal_inventory_item', { entryId });
    } catch (err) {
      throw normalizeRpcError(err);
    }
  }

  async pickDirectory(title?: string): Promise<string | null> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      title: title || '选择要扫描的文件夹',
    });
    return typeof selected === 'string' ? selected : null;
  }

  async getHostPlatform(): Promise<PlatformKind> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<PlatformKind>('host_platform');
  }

  async setWindowScheme(scheme: 'light' | 'dark'): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_window_scheme', { scheme });
  }

  async setAppLocale(locale: ResolvedLocale): Promise<void> {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_app_locale', { locale });
  }
}

class HttpBridgeTransport implements CoreTransport {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
    });
    const payload = (await res.json()) as { result?: T; error?: RpcErrorPayload };
    if (payload.error) {
      throw new CoreRpcError(payload.error);
    }
    return payload.result as T;
  }

  onNotification(listener: (notification: CoreNotification) => void): () => void {
    const source = new EventSource(`${this.baseUrl}/events`);
    source.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as CoreNotification;
        listener(parsed);
      } catch {
        // ignore malformed bridge event
      }
    };
    return () => source.close();
  }

  onMenuAction(_listener: (action: MenuActionId) => void): () => void {
    return () => {};
  }

  async revealScanItem(scanId: string, itemId: string): Promise<void> {
    await fetch(`${this.baseUrl}/reveal-scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scanId, itemId }),
    });
  }

  async revealExcludedItem(recordId: string): Promise<void> {
    await fetch(`${this.baseUrl}/reveal-excluded`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordId }),
    });
  }

  async revealInventoryItem(entryId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/reveal-inventory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId }),
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => ({}))) as { error?: RpcErrorPayload };
      if (payload.error) {
        throw new CoreRpcError(payload.error);
      }
    }
  }

  async pickDirectory(): Promise<string | null> {
    return null;
  }

  async getHostPlatform(): Promise<PlatformKind> {
    try {
      const res = await fetch(`${this.baseUrl}/platform`);
      const data = (await res.json()) as { platform?: PlatformKind };
      return data.platform ?? detectBrowserPlatform();
    } catch {
      return detectBrowserPlatform();
    }
  }

  async setWindowScheme(_scheme: 'light' | 'dark'): Promise<void> {}

  async setAppLocale(_locale: ResolvedLocale): Promise<void> {}
}

export function createDefaultTransport(): CoreTransport {
  if (typeof window !== 'undefined') {
    if (window.__AI_CLEANER_TRANSPORT__) {
      return window.__AI_CLEANER_TRANSPORT__;
    }
    if (isTauriRuntime()) {
      return new TauriCoreTransport();
    }
    const bridgeUrl =
      window.__AI_CLEANER_BRIDGE_URL__ ||
      (import.meta.env?.VITE_BRIDGE_URL as string | undefined) ||
      new URLSearchParams(window.location.search).get('bridge');
    if (bridgeUrl) {
      return new HttpBridgeTransport(bridgeUrl);
    }
  }
  return new TauriCoreTransport();
}

export class CoreClient {
  readonly transport: CoreTransport;

  constructor(transport: CoreTransport = createDefaultTransport()) {
    this.transport = transport;
  }

  private handshakePromise: Promise<HandshakeResult> | null = null;

  /**
   * 每个 CoreClient 只握手一次：启动序列（`bootTheme`）与 App 的启动加载共用同一个结果，
   * 失败时两者拿到同一个错误，App 仍据此显示握手失败横幅。
   */
  handshake(): Promise<HandshakeResult> {
    if (!this.handshakePromise) {
      this.handshakePromise = this.transport.request<HandshakeResult>('core.handshake', {
        protocolVersion: PROTOCOL_VERSION,
        clientVersion: CLIENT_VERSION,
        locale: typeof navigator !== 'undefined' ? navigator.language || 'zh-Hans' : 'zh-Hans',
      });
    }
    return this.handshakePromise;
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

  listCustomDirs(): Promise<{ directories: CustomScanDirectoryDTO[] }> {
    return this.transport.request('customDirs.list', {});
  }

  validateCustomDir(path: string): Promise<CustomDirValidateResponse> {
    return this.transport.request('customDirs.validate', { path });
  }

  addCustomDir(params: {
    path: string;
    displayName?: string;
    category: ScanCategory;
    mode: ScanTargetMode;
  }): Promise<{ directory: CustomScanDirectoryDTO }> {
    return this.transport.request('customDirs.add', params);
  }

  removeCustomDir(id: string): Promise<Record<string, never>> {
    return this.transport.request('customDirs.remove', { id });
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
}

/** 缺失或未知的 `themeId` 规范化为 `'default'`；`seasonalPromptYear` 非数字时为 `null`；`language` 规范化为 `'system'`。 */
export function normalizeSettings(dto: SettingsDTO): NormalizedSettingsDTO {
  const themeId = normalizeThemeId(dto.themeId);
  const year = dto.seasonalPromptYear;
  const seasonalPromptYear = typeof year === 'number' && Number.isFinite(year) ? year : null;
  const language: LanguagePreference = normalizeLanguagePreference(dto.language);
  return { ...dto, themeId, seasonalPromptYear, language };
}
