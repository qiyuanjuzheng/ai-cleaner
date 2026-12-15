import { version as packageVersion } from '../../package.json';

export type PlatformKind = 'macos' | 'windows' | 'linux';
export type AppearanceMode = 'light' | 'dark' | 'system';
export type LanguagePreference = 'system' | 'zh-CN' | 'en' | 'ja';
export type ResolvedLocale = 'zh-CN' | 'en' | 'ja';

export type LocalizedParamValue = string | number | LocalizedMessageDTO;

export interface LocalizedMessageDTO {
  key: string;
  params?: Record<string, LocalizedParamValue>;
}

export type ScanCategory =
  | 'sessions'
  | 'cache'
  | 'temporary'
  | 'logs'
  | 'custom'
  | 'protectedData';

export type CleanupRecommendation =
  | 'recommended'
  | 'reviewSuggested'
  | 'notRecommended';

export type ClientKind =
  | 'builtInClient'
  | 'otherAITemp'
  | 'unattributedTemp'
  | 'genericWorktrees';

export type ItemAgeFilter = 'all' | 'olderThan7Days' | 'olderThan30Days' | 'olderThan90Days';

export type ItemSortOrder = 'sizeDesc' | 'sizeAsc' | 'modifiedDesc' | 'modifiedAsc' | 'nameAsc';

export type ItemGroupBy = 'recommendation' | 'project';

export type ScanStage = 'scanningClients' | 'analyzingCacheFiles' | 'tallyingCleanableSpace';

export type ScanClientDetectionState = 'detecting' | 'measured';

export type SelectionOp =
  | 'toggle'
  | 'selectRecommendedInScope'
  | 'selectSafeBuckets'
  | 'selectSection'
  | 'deselectSection'
  | 'toggleSection'
  | 'selectProjectGroup'
  | 'deselectProjectGroup'
  | 'toggleProjectGroup'
  | 'selectAllVisible'
  | 'invertVisible'
  | 'clearVisible'
  | 'clearAll';

export type ScopeDTO =
  | { kind: 'all' }
  | { kind: 'worktrees' }
  | { kind: 'client'; clientId: string }
  | { kind: 'clientProjects'; clientId: string; projectId: string }
  | { kind: 'projectSpace'; projectId: string };

export interface FilterDTO {
  search?: string | null;
  category?: ScanCategory | null;
  recommendation?: CleanupRecommendation | null;
  age?: ItemAgeFilter | null;
  matchingRuleIds?: string[] | null;
  matchingClientIds?: string[] | null;
  matchingCategories?: ScanCategory[] | null;
  matchingRecommendations?: CleanupRecommendation[] | null;
  matchRecentlyModified?: boolean | null;
}

export interface RpcErrorData {
  name: string;
  reason?: string;
  itemId?: string;
  path?: string;
  localizedMessage?: LocalizedMessageDTO;
}

export interface RpcErrorPayload {
  code: number;
  message: string;
  data?: RpcErrorData;
}

export interface HandshakeResult {
  protocolVersion: string;
  coreVersion: string;
  platform: PlatformKind;
  capabilities: string[];
}

export interface ScanProgressClientDTO {
  id: string;
  name: string;
  symbolName: string;
  accentToken: string;
  kind: ClientKind;
  state: ScanClientDetectionState;
  cleanableBytes: number;
  itemCount: number;
  /** 首次 measured 时分配的单调完成序号；检测中或旧版 sidecar 缺省。 */
  measuredSeq?: number;
}

export interface ScanProgressNotification {
  scanId: string;
  stage: ScanStage;
  scannedFileCount: number;
  cleanableBytes: number;
  clients: ScanProgressClientDTO[];
}

export interface SafeBucketSummaryDTO {
  category: ScanCategory;
  itemCount: number;
  totalBytes: number;
  clientIds: string[];
}

export interface ReportSummaryDTO {
  scannedAt: string;
  totalBuiltInProfilesCount: number;
  detectedBuiltInClientsCount: number;
  skippedProtectedCount: number;
  totalSizeBytes: number;
  recommendedSizeBytes: number;
  reviewSuggestedSizeBytes: number;
  protectedSizeBytes: number;
  totalDiskFootprintBytes: number;
  totalItemCount: number;
  totalRecommendedCount: number;
  totalReviewSuggestedCount: number;
  totalProtectedItemCount: number;
  worktreeCount?: number;
  worktreeSizeBytes?: number;
  projectSpaceCount?: number;
  projectSpaceSizeBytes?: number;
  safeBuckets?: SafeBucketSummaryDTO[];
  preservedSessionCount?: number;
}

export interface ScanCompletedNotification {
  scanId: string;
  status: 'completed' | 'cancelled' | 'failed';
  reportRevision: number;
  summary: ReportSummaryDTO | null;
  error?: RpcErrorPayload;
}

export type CoreNotification =
  | { jsonrpc: '2.0'; method: 'scan.progress'; params: ScanProgressNotification }
  | { jsonrpc: '2.0'; method: 'scan.completed'; params: ScanCompletedNotification };

export interface ClientInstallStatusDTO {
  installed: boolean;
  running: boolean;
}

export interface ClientSummaryDTO {
  id: string;
  name: string;
  symbolName: string;
  accentToken: string;
  kind: ClientKind;
  itemCount: number;
  totalSizeBytes: number;
  recommendedSizeBytes: number;
  reviewSuggestedSizeBytes: number;
  protectedSizeBytes: number;
  install?: ClientInstallStatusDTO;
}

/** 活跃会话守卫单条判定原因（跨语言稳定 key + 结构化本地化文案）。 */
export interface SessionGuardReasonDTO {
  key: string;
  detail?: string;
  message?: LocalizedMessageDTO;
}

/** 单次清理中活跃会话守卫的生效情况（旧版边车缺省）。 */
export interface SessionGuardSummaryDTO {
  guardedActiveSessionCount: number;
  overriddenActiveSessionCount: number;
  runningLockBlockedCount: number;
  guardedActiveSessionNames: string[];
  overriddenActiveSessionNames: string[];
}

export type ProjectSpaceItemKind = 'session' | 'taskWorkspace' | 'worktree';

export type ProjectSpaceKind = 'gitRepo' | 'workspace' | 'ephemeral' | 'unidentified';

export interface ProjectSpaceSummaryDTO {
  projectId: string;
  name: string;
  workspacePath?: string;
  identifiedBytes: number;
  recommendedBytes: number;
  protection: 'none' | 'partial' | 'full';
  isProjectProtected: boolean;
  spaceKind?: ProjectSpaceKind;
  clientIds?: string[];
  itemCount?: number;
  sessionCount?: number;
  taskWorkspaceCount?: number;
  worktreeCount?: number;
}

export interface CleanableItemDTO {
  projectSpaceKind?: ProjectSpaceItemKind;
  id: string;
  clientId: string;
  clientName: string;
  ruleId: string;
  displayName: string;
  preferredTitle: string;
  sessionTitle?: string;
  sessionProjectName?: string;
  fileName: string;
  path: string;
  category: ScanCategory;
  recommendation: CleanupRecommendation;
  safetyNote: string;
  hardProtectionReason?: string;
  displayNameMessage?: LocalizedMessageDTO;
  preferredTitleMessage?: LocalizedMessageDTO;
  safetyNoteMessage?: LocalizedMessageDTO;
  hardProtectionMessage?: LocalizedMessageDTO;
  /** 守卫判定的活跃会话目录：默认排除出清理项并置灰，仅在显式风险确认后纳入。 */
  isGuardedActiveSession?: boolean;
  sessionGuardReasons?: SessionGuardReasonDTO[];
  requiresIndividualSelection: boolean;
  bulkSelectable: boolean;
  selected: boolean;
  sourceBadge?: string;
  sourceBadgeKey?: 'tmpSystem' | 'tmpUser' | 'repoWorktree' | string;
  isRecentlyModified: boolean;
  isSessionArtifact: boolean;
  isWorktree?: boolean;
  isDirectory: boolean;
  /** Legacy RPC v1 marker for inventory cleanup items. */
  isCustom: boolean;
  sizeBytes: number;
  fileCount: number;
  modifiedAt: string;
  artifacts?: CleanableItemDTO[];
}

export interface ItemGroupDTO {
  recommendation: CleanupRecommendation;
  itemCount: number;
  totalBytes: number;
  allBulkSelected: boolean;
}

export interface ProjectItemGroupDTO {
  projectId: string;
  name: string;
  workspacePath?: string;
  itemCount: number;
  totalBytes: number;
  bulkSelectableCount: number;
  individualOnlyCount: number;
  allBulkSelected: boolean;
  selectedCount?: number;
  isProtected: boolean;
}

export interface ItemsQueryResponse {
  reportRevision: number;
  total: number;
  groups: ItemGroupDTO[];
  projectGroups?: ProjectItemGroupDTO[];
  items: CleanableItemDTO[];
}

export interface SelectionSummaryDTO {
  selectionRevision: number;
  selectedCount: number;
  selectedBytes: number;
  hasNotRecommended: boolean;
  hasReviewSuggested?: boolean;
}

export interface TrashPreviewResponse {
  confirmationToken: string;
  totalBytes: number;
  hasNotRecommended: boolean;
  items: CleanableItemDTO[];
}

export interface TrashedItemRecordDTO {
  item: CleanableItemDTO;
  resultingTrashPath: string | null;
  trashedBytes: number;
}

export interface CleanupFailureDTO {
  item: CleanableItemDTO;
  reason: string;
  reasonMessage?: LocalizedMessageDTO;
}

export interface CleanupResultDTO {
  trashedItems: TrashedItemRecordDTO[];
  skippedProtectedItems: CleanupFailureDTO[];
  failedItems: CleanupFailureDTO[];
  trashedCount: number;
  freedBytes: number;
  completedAt: string;
  /** 活跃会话守卫生效情况（未拦截任何目录时缺省）。 */
  sessionGuard?: SessionGuardSummaryDTO;
}

export interface ClientCleanupDeltaDTO {
  clientID: string;
  clientName: string;
  freedBytes: number;
  itemCount: number;
}

export interface CategoryCleanupDeltaDTO {
  category: ScanCategory;
  freedBytes: number;
  itemCount: number;
}

export type CleanupOperationKind = 'cleanup' | 'uninstall' | 'devCache';

export interface CleanupHistoryRecordDTO {
  id: string;
  timestamp: string;
  freedBytes: number;
  trashedCount: number;
  clientBreakdown: ClientCleanupDeltaDTO[];
  categoryBreakdown: CategoryCleanupDeltaDTO[];
  sampleItemNames: string[];
  kind?: CleanupOperationKind;
  /** 活跃会话守卫生效情况（旧记录或未拦截任何目录时缺省）。 */
  sessionGuard?: SessionGuardSummaryDTO | null;
}

export type UninstallTier = 'app' | 'residual' | 'userData' | 'credentials';
export type UninstallEntryKind = 'appBundle' | 'binary' | 'package' | 'residue' | 'data';

export interface UninstallEntryDTO {
  id: string;
  kind: UninstallEntryKind;
  tier: UninstallTier;
  displayName: string;
  path: string | null;
  commandLine: string | null;
  sizeBytes: number;
  fileCount: number;
  isDirectory: boolean;
  isPackage: boolean;
  isNativeUninstaller?: boolean;
}

export interface UninstallSkippedEntryDTO {
  displayName: string;
  path: string;
  reason: string;
  reasonMessage?: LocalizedMessageDTO;
}

export interface UninstallBlockerDTO {
  kind: 'running' | 'nothingToUninstall' | 'protectionUnreadable';
  process?: string;
  message: string;
}

export interface UninstallPlanDTO {
  clientId: string;
  clientName: string;
  includeUserData: boolean;
  includeCredentials: boolean;
  totalBytes: number;
  isExecutable: boolean;
  entries: UninstallEntryDTO[];
  skipped: UninstallSkippedEntryDTO[];
  blockers: UninstallBlockerDTO[];
  warnings: string[];
  warningMessages?: LocalizedMessageDTO[];
}

export interface UninstallPreviewResponse {
  confirmationToken: string | null;
  plan: UninstallPlanDTO;
}

export interface TrashedUninstallRecordDTO {
  entry: UninstallEntryDTO;
  resultingTrashPath: string | null;
  trashedBytes: number;
}

export interface UninstallPackageOutcomeDTO {
  entry: UninstallEntryDTO;
  commandLine: string;
  success: boolean;
  message: string;
  messageDetail?: LocalizedMessageDTO;
}

export interface UninstallFailureDTO {
  entry: UninstallEntryDTO;
  reason: string;
  reasonMessage?: LocalizedMessageDTO;
}

export interface UninstallResultDTO {
  clientId: string;
  clientName: string;
  trashed: TrashedUninstallRecordDTO[];
  packageOutcomes: UninstallPackageOutcomeDTO[];
  skipped: UninstallFailureDTO[];
  failed: UninstallFailureDTO[];
  freedBytes: number;
  hasFailures: boolean;
  completedAt: string;
}

export interface UninstallExecuteResponse {
  result: UninstallResultDTO;
  reportRevision?: number;
  historyRecord?: CleanupHistoryRecordDTO;
  historyError?: RpcErrorPayload;
}

export interface TrashExecuteResponse {
  result: CleanupResultDTO;
  reportRevision: number;
  historyRecord?: CleanupHistoryRecordDTO;
  historyError?: RpcErrorPayload;
}

export interface ExcludedItemRecordDTO {
  id: string;
  normalizedPath: string;
  displayName: string;
  clientID: string;
  clientName: string;
  category: ScanCategory;
  isDirectory: boolean;
  excludedAt: string;
  sessionProjectName?: string;
  isProject?: boolean;
}

export interface ExcludedListResponse {
  records: ExcludedItemRecordDTO[];
  statuses: Record<string, boolean>;
}

export interface ExcludedProjectResponse {
  record: ExcludedItemRecordDTO;
  reportRevision: number;
  selection: SelectionSummaryDTO;
}

export interface RepoRootDTO {
  id: string;
  displayName: string;
  path: string;
  addedAt: string;
}

export interface RepoRootsListResponse {
  roots: RepoRootDTO[];
  statuses: Record<string, boolean>;
}

export interface RepoRootValidateResponse {
  allowed: boolean;
  reason?: string;
  reasonMessage?: LocalizedMessageDTO;
}

export interface ProjectSummaryDTO {
  projectId: string;
  name: string;
  sessionCount: number;
  sizeBytes: number;
  isProtected: boolean;
  workspacePath?: string;
}

export interface DiskCapacityDTO {
  total: number | null;
  available: number | null;
}

export type ThemeId = 'default' | 'kiroween';

export interface SettingsDTO {
  appearanceMode: AppearanceMode;
  /** 旧版边车不返回该字段。 */
  themeId?: ThemeId;
  /** 旧版边车不返回该字段。 */
  seasonalPromptYear?: number | null;
  /** 旧版边车不返回该字段。 */
  language?: LanguagePreference;
  /** 已停用的内置客户端 ID 列表（缺省为空）。 */
  disabledBuiltInClientIds?: string[];
}

/** `settings.set` 的部分补丁：只更新传入的字段。 */
export type SettingsPatch = Partial<{
  appearanceMode: AppearanceMode;
  themeId: ThemeId;
  seasonalPromptYear: number;
  language: LanguagePreference;
}>;

/** 经 CoreClient 规范化后的设置：`themeId`、`seasonalPromptYear` 与 `language` 一定存在。 */
export type NormalizedSettingsDTO = SettingsDTO & {
  themeId: ThemeId;
  seasonalPromptYear: number | null;
  language: LanguagePreference;
};

export type PluginTrustTier = 'officialRegistry' | 'localUnverified';
export type PluginKind = 'client' | 'extension';
export type PluginLoadStatus = 'active' | 'disabled' | 'error';

export interface DroppedPluginRuleDTO {
  readonly ruleId: string;
  readonly path: string;
  readonly reason: string;
  readonly reasonMessage?: LocalizedMessageDTO;
}

export interface PluginLocaleRuleCopyDTO {
  readonly displayName?: string;
  readonly explanation?: string;
}

export interface PluginLocaleBundleDTO {
  readonly name?: string;
  readonly description?: string;
  readonly protectedSummary?: string;
  readonly rules: Readonly<Record<string, PluginLocaleRuleCopyDTO>>;
  readonly installEntries: Readonly<Record<string, string>>;
}

export interface BuiltInClientRuleSummaryDTO {
  readonly id: string;
  readonly displayName: string;
  readonly category: ScanCategory;
  readonly path: string;
  readonly recommendation: CleanupRecommendation;
}

export interface BuiltInClientPackDTO {
  readonly id: string;
  readonly name: string;
  readonly symbolName: string;
  readonly accentToken: string;
  readonly description: string;
  readonly protectedSummary: string;
  readonly enabled: boolean;
  readonly ruleCount: number;
  readonly hasUninstall: boolean;
  readonly tempSignatures: readonly string[];
  readonly rules: readonly BuiltInClientRuleSummaryDTO[];
}

export interface PluginsListResponse {
  readonly plugins: InstalledPluginDTO[];
  readonly builtInClients?: BuiltInClientPackDTO[];
}

export interface PluginSetEnabledResponse {
  readonly plugin?: InstalledPluginDTO;
  readonly builtInClient?: BuiltInClientPackDTO;
}

export interface InstalledPluginDTO {
  readonly id: string;
  readonly kind: PluginKind;
  readonly extendsClientId?: string;
  readonly version: string;
  readonly name: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly status: PluginLoadStatus;
  readonly trustTier: PluginTrustTier;
  readonly tampered: boolean;
  readonly ruleCount: number;
  readonly droppedRules: readonly DroppedPluginRuleDTO[];
  readonly hasUninstall: boolean;
  readonly uninstallActive: boolean;
  readonly accentColor?: string;
  readonly logoDataUrl?: string;
  readonly logoLightDataUrl?: string;
  readonly logoDarkDataUrl?: string;
  readonly locales: Readonly<Record<string, PluginLocaleBundleDTO>>;
  readonly errorReason?: string;
  readonly errorMessage?: LocalizedMessageDTO;
}

export type InventorySourceKind = 'skillsRoot' | 'mcpConfig';
export type MCPConfigFormat = 'json' | 'jsonc' | 'toml';
export type InventoryTrustTier = 'builtIn' | 'officialRegistry' | 'localUnverified';
export type InventorySourceStatus = 'ok' | 'empty' | 'unreadable' | 'parseError';
export type UnlinkedMountKind = 'dangling' | 'unresolved';
export type SkillDedupeGroupKind = 'sharedMounts' | 'duplicateCopies' | 'nameCollision' | 'standalone';
export type MCPTransport = 'stdio' | 'http' | 'sse' | 'unknown';
export type MCPHealthStatus = 'ok' | 'warn' | 'broken' | 'unknown';

export interface InventorySourceDTO {
  sourceId: string;
  clientId: string;
  kind: InventorySourceKind;
  path: string;
  format?: MCPConfigFormat;
  trust: InventoryTrustTier;
  allowsCleanup: boolean;
  status: InventorySourceStatus;
}

export interface RejectedInventorySourceDTO {
  clientId: string;
  kind: InventorySourceKind;
  rawPath: string;
  reason: string;
  reasonMessage: LocalizedMessageDTO;
}

export interface SkillEntityKeyDTO {
  volumeId: number;
  fileId: number;
  fileIdHigh: number;
}

export interface SkillMountDTO {
  entryId: string;
  sourceId: string;
  clientId: string;
  name: string;
  path: string;
  targetPath: string;
  trust: InventoryTrustTier;
  allowsCleanup: boolean;
  removable: boolean;
}

export interface UnlinkedSkillMountDTO {
  entryId: string;
  sourceId: string;
  clientId: string;
  name: string;
  path: string;
  targetPath?: string;
  kind: UnlinkedMountKind;
  trust: InventoryTrustTier;
  allowsCleanup: boolean;
  removable: boolean;
}

export interface SkillEntityDTO {
  entryId: string;
  sourceId: string;
  clientId: string;
  entityKey: SkillEntityKeyDTO;
  name: string;
  description?: string;
  version?: string;
  path: string;
  sizeBytes: number;
  reclaimableBytes: number;
  sharedBytes: number;
  fileCount: number;
  modifiedAt: string;
  contentHash: string;
  trust: InventoryTrustTier;
  allowsCleanup: boolean;
  managedByLock: boolean;
  mounts: SkillMountDTO[];
  dependentMountCount: number;
  depsMissing: string[];
  depsUnknown: string[];
  removable: boolean;
}

export interface SkillDedupeGroupDTO {
  groupId: string;
  name: string;
  kind: SkillDedupeGroupKind;
  entityIds: string[];
  keptEntityId?: string;
  removableEntityIds: string[];
  switchedForDependents: boolean;
  reclaimableBytes: number;
}

export interface MCPServerDTO {
  entryId: string;
  sourceId: string;
  clientId: string;
  name: string;
  transport: MCPTransport;
  command?: string;
  args: string[];
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  scope: string;
  projectPath?: string;
  configPath: string;
  status: MCPHealthStatus;
  statusReason?: string;
  statusReasonMessage?: LocalizedMessageDTO;
  commandOutsidePath: boolean;
}

export interface InventoryListResponse {
  revision: number;
  generatedAt: string;
  sources: InventorySourceDTO[];
  rejectedSources: RejectedInventorySourceDTO[];
  skillEntities: SkillEntityDTO[];
  unlinkedMounts: UnlinkedSkillMountDTO[];
  groups: SkillDedupeGroupDTO[];
  mcpServers: MCPServerDTO[];
}

export type PlannedRemovalKindDTO = 'duplicateCopy' | 'danglingMount';

export interface PlannedRemovalDTO {
  entryId: string;
  groupId: string;
  path: string;
  kind: PlannedRemovalKindDTO;
  bytes: number;
}

export interface PlanGroupDTO {
  groupId: string;
  name: string;
  keptEntryId: string;
  keptPath: string;
}

export interface SkippedRemovalDTO {
  entryId: string;
  path: string;
  reason: string;
  reasonMessage: LocalizedMessageDTO;
}

export interface InventoryCleanupPlanDTO {
  groups: PlanGroupDTO[];
  removals: PlannedRemovalDTO[];
  skipped: SkippedRemovalDTO[];
}

export interface InventoryPreviewResponse {
  token: string;
  revision: number;
  plan: InventoryCleanupPlanDTO;
  totalBytes: number;
}

export interface InventoryExecuteResponse {
  result: CleanupResultDTO;
  historyRecord?: CleanupHistoryRecordDTO;
  historyError?: RpcErrorPayload;
}

export type DevCacheToolID =
  | 'uv'
  | 'pnpm'
  | 'homebrew'
  | 'pip'
  | 'npm'
  | 'yarn'
  | 'bun'
  | 'cargo'
  | 'cargoTarget';

export type DevCacheEcosystem = 'python' | 'javascript' | 'rust' | 'system';

export type DevCacheScope = 'globalCache' | 'projectBuild';

export type DevCacheActionKind = 'cliPrune' | 'trashDirectory';

export type DevCacheItemStatus =
  | 'ready'
  | 'cliUnavailable'
  | 'runningBlocked'
  | 'empty'
  | 'protected';

export type DevCacheExecuteStatus = 'succeeded' | 'blocked' | 'failed';

export interface DevCacheScanItemDTO {
  id: string;
  toolID: DevCacheToolID;
  toolName: string;
  subLabelKey?: string;
  projectName?: string;
  ecosystem: DevCacheEcosystem;
  scope: DevCacheScope;
  cachePath: string;
  sizeBytes: number;
  sizeIsEstimate: boolean;
  actionKind: DevCacheActionKind;
  commandPreview?: string;
  status: DevCacheItemStatus;
  statusReason?: string;
  statusMessage?: LocalizedMessageDTO;
}

export interface DevCacheSnapshotDTO {
  snapshotID: string;
  scannedAt: string;
  items: DevCacheScanItemDTO[];
  totalBytes: number;
  readyTrashBytes: number;
  readyPruneTotalBytes: number;
  configuredRepoRootCount: number;
}

export interface DevCachePreviewItemDTO {
  id: string;
  toolID: DevCacheToolID;
  toolName: string;
  subLabelKey?: string;
  projectName?: string;
  ecosystem: DevCacheEcosystem;
  scope: DevCacheScope;
  cachePath: string;
  sizeBytes: number;
  sizeIsEstimate: boolean;
  actionKind: DevCacheActionKind;
  commandPreview?: string;
  blocked: boolean;
  statusReason?: string;
  statusMessage?: LocalizedMessageDTO;
}

export interface DevCachePreviewResultDTO {
  snapshotID: string;
  executableItems: DevCachePreviewItemDTO[];
  blockedItems: DevCachePreviewItemDTO[];
  trashBytes: number;
  pruneTotalBytes: number;
}

export interface DevCacheExecuteItemResultDTO {
  id: string;
  toolID: DevCacheToolID;
  toolName: string;
  subLabelKey?: string;
  projectName?: string;
  actionKind: DevCacheActionKind;
  status: DevCacheExecuteStatus;
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  statusReason?: string;
  commandOutputSummary?: string;
  messageDetail?: LocalizedMessageDTO;
}

export interface DevCacheExecuteResultDTO {
  snapshotID: string;
  results: DevCacheExecuteItemResultDTO[];
  totalFreedBytes: number;
  succeededCount: number;
  blockedCount: number;
  failedCount: number;
  snapshot: DevCacheSnapshotDTO;
  historyError?: string;
}

export type SidebarSelection =
  | { kind: 'allClients' }
  | { kind: 'projectSpace'; clientId?: string }
  | { kind: 'worktrees' }
  | { kind: 'inventory' }
  | { kind: 'devCache' }
  | { kind: 'history' }
  | { kind: 'excluded' }
  | { kind: 'plugins' }
  | { kind: 'client'; clientId: string };

export type MenuActionId =
  | 'app.checkForUpdates'
  | 'scan.start'
  | 'nav.history'
  | 'nav.excluded'
  | 'selection.recommended'
  | 'selection.selectAll'
  | 'selection.invert'
  | 'selection.clear';

export const PROTOCOL_VERSION = '1.0';
declare const __AI_CLEANER_UI_VERSION__: string;
export const CLIENT_VERSION = typeof __AI_CLEANER_UI_VERSION__ === 'string'
  ? __AI_CLEANER_UI_VERSION__
  : packageVersion;
export const GENERIC_WORKTREES_CLIENT_ID = '_generic-worktrees';
export const OTHER_AI_TEMP_CLIENT_ID = 'other-ai-temp';
export const UNATTRIBUTED_TEMP_CLIENT_ID = 'system-tmp-unattributed';
export const SHARED_SKILLS_LIBRARY_CLIENT_ID = 'agents';
export const INVENTORY_CLIENT_ID = 'inventory';
