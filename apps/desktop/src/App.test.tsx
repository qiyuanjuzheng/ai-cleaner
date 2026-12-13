import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, AUTO_UPDATE_CHECK_DELAY_MS } from './App';
import { bootTheme, type BootThemeResult } from './lib/bootTheme';
import type { SelectThemeOptions } from './lib/themeController';
import type { ThemeChoice } from './lib/themes';
import { CoreClient, CoreRpcError } from './rpc/client';
import type { CoreTransport } from './rpc/client';
import type {
  CleanableItemDTO,
  CleanupHistoryRecordDTO,
  CoreNotification,
  InstalledPluginDTO,
  MenuActionId,
  PlatformKind,
  SelectionSummaryDTO,
} from './rpc/types';

/**
 * 透传的 `selectTheme` 观察点：真实控制器照常工作，只额外记录每次调用的参数，
 * 用于断言面板选择以来源 `panel` 与卡片中心原点进入控制器（需求 3.6）。
 */
const themeSpy = vi.hoisted(() => ({
  selectTheme: vi.fn<(choice: ThemeChoice, opts: SelectThemeOptions) => void>(),
}));

/** `@tauri-apps/api/core` 的 `invoke` 替身：仅 App 更新流程静态依赖它。 */
const tauriInvoke = vi.hoisted(() => vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>());
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauriInvoke }));

vi.mock('./lib/themeController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/themeController')>();
  const { useMemo } = await import('react');
  return {
    ...actual,
    useThemeController: () => {
      const value = actual.useThemeController();
      return useMemo(
        () => ({
          ...value,
          selectTheme: (choice: ThemeChoice, opts: SelectThemeOptions) => {
            themeSpy.selectTheme(choice, opts);
            value.selectTheme(choice, opts);
          },
        }),
        [value],
      );
    },
  };
});

interface MockTransportOptions {
  platform?: PlatformKind;
  failHandshake?: boolean;
  /** 已保存的主题设置，默认 `default` + `light`。 */
  saved?: { themeId: 'default' | 'kiroween'; appearanceMode: 'light' | 'dark' | 'system' };
  /** 握手在多少 ms 后返回；`null` 表示永不返回。默认立即返回。 */
  handshakeDelayMs?: number | null;
  /** `settings.get` 在多少 ms 后返回；`null` 表示永不返回。默认立即返回。 */
  settingsDelayMs?: number | null;
  /** `settings.get` 在延迟后被拒绝。 */
  failSettingsGet?: boolean;
  /** 已保存的 `seasonalPromptYear`，默认 `null`（从未显示过季节邀请）。 */
  seasonalPromptYear?: number | null;
  /** 记录季节邀请已显示的 `settings.set({ seasonalPromptYear })` 被拒绝。 */
  failPromptYearWrite?: boolean;
  /** `scan.start` 之后多少 ms 才推送进度与完成通知，默认 0。 */
  scanCompleteDelayMs?: number;
  /** 预置已安装插件列表。 */
  plugins?: InstalledPluginDTO[];
  /** 是否在扫描摘要中附带 safeBuckets 与 preservedSessionCount。 */
  includeSafeBuckets?: boolean;
}

/** 在 `ms` 后继续（使用调用时的全局 `setTimeout`，兼容假计时器）；`null` 表示永不继续。 */
function wait(ms: number | null | undefined): Promise<void> {
  if (ms === undefined || ms === 0) return Promise.resolve();
  if (ms === null) return new Promise(() => {});
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockTransport(options?: MockTransportOptions) {
  const platform: PlatformKind = options?.platform ?? 'macos';
  let notificationListener: ((n: CoreNotification) => void) | null = null;
  let menuListener: ((a: MenuActionId) => void) | null = null;

  let selectedIds = new Set<string>();
  let excludedIds = new Set<string>();
  let projectProtected = false;
  let history: CleanupHistoryRecordDTO[] = [];
  let appearance: 'light' | 'dark' | 'system' = options?.saved?.appearanceMode ?? 'light';
  let themeId: 'default' | 'kiroween' = options?.saved?.themeId ?? 'default';
  let promptYear: number | null = options?.seasonalPromptYear ?? null;
  let scanCount = 0;
  let currentScanId: string | null = null;

  const items: CleanableItemDTO[] = [
    {
      id: 'item-rec-1',
      clientId: 'codex',
      clientName: 'Codex',
      ruleId: 'codex-tmp',
      displayName: '临时文件',
      preferredTitle: 'stale.tmp',
      fileName: 'stale.tmp',
      path: '/Users/test/.codex/tmp/stale.tmp',
      category: 'temporary',
      recommendation: 'recommended',
      safetyNote: '临时文件，可安全清理。',
      requiresIndividualSelection: false,
      bulkSelectable: true,
      selected: false,
      isRecentlyModified: false,
      isSessionArtifact: false,
      isDirectory: false,
      isCustom: false,
      sizeBytes: 2048,
      fileCount: 1,
      modifiedAt: '2026-11-20T10:00:00Z',
    },
    {
      id: 'item-sess-1',
      clientId: 'codex',
      clientName: 'Codex',
      ruleId: 'codex-sessions',
      displayName: '会话记录',
      preferredTitle: 'Refactor cross-platform Tauri architecture',
      sessionTitle: 'Refactor cross-platform Tauri architecture with full Swift Core sidecar parity',
      sessionProjectName: 'ai-cleaner',
      fileName: 'rollout-1.jsonl',
      path: '/Users/test/.codex/sessions/2026/11/20/rollout-1.jsonl',
      category: 'sessions',
      recommendation: 'reviewSuggested',
      safetyNote: '旧会话记录，建议按需清理。',
      requiresIndividualSelection: false,
      bulkSelectable: true,
      selected: false,
      isRecentlyModified: false,
      isSessionArtifact: false,
      isDirectory: false,
      isCustom: false,
      sizeBytes: 4096,
      fileCount: 1,
      modifiedAt: '2026-11-20T11:00:00Z',
    },
    {
      id: 'item-risk-1',
      clientId: 'codex',
      clientName: 'Codex',
      ruleId: 'codex-risk',
      displayName: '模型缓存',
      preferredTitle: 'local-model.bin',
      fileName: 'local-model.bin',
      path: '/Users/test/.codex/models/local-model.bin',
      category: 'cache',
      recommendation: 'notRecommended',
      safetyNote: '删除后需要重新下载模型。',
      requiresIndividualSelection: true,
      bulkSelectable: false,
      selected: false,
      isRecentlyModified: false,
      isSessionArtifact: false,
      isDirectory: false,
      isCustom: false,
      sizeBytes: 8192,
      fileCount: 1,
      modifiedAt: '2026-11-20T12:00:00Z',
    },
  ];

  const visibleItems = () =>
    items
      .filter((i) => !excludedIds.has(i.id))
      .map((i) => ({
        ...i,
        selected: selectedIds.has(i.id),
        hardProtectionReason:
          projectProtected && i.id === 'item-sess-1' ? '所属项目已受保护' : i.hardProtectionReason,
      }));

  const summaryOfSelection = (): SelectionSummaryDTO => {
    const chosen = visibleItems().filter((i) => selectedIds.has(i.id));
    return {
      selectionRevision: selectedIds.size + 1,
      selectedCount: chosen.length,
      selectedBytes: chosen.reduce((s, i) => s + i.sizeBytes, 0),
      hasNotRecommended: chosen.some((i) => i.recommendation === 'notRecommended'),
      hasReviewSuggested: chosen.some((i) => i.recommendation === 'reviewSuggested'),
    };
  };

  const scanNotFound = new CoreRpcError({
    code: -32002,
    message: 'Scan not found',
    data: { name: 'SCAN_NOT_FOUND' },
  });
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (typeof params.scanId === 'string' && params.scanId !== currentScanId) {
      throw scanNotFound;
    }
    if (method === 'core.handshake') {
      await wait(options?.handshakeDelayMs);
      if (options?.failHandshake) {
        throw new CoreRpcError({
          code: -32000,
          message: 'Protocol version mismatch',
          data: { name: 'PROTOCOL_VERSION_MISMATCH' },
        });
      }
      return {
        protocolVersion: '1.0',
        coreVersion: '2.4.1',
        platform,
        capabilities: ['scan', 'items', 'selection', 'trash', 'history', 'excluded', 'projects', 'settings'],
      };
    }
    if (method === 'settings.get') {
      await wait(options?.settingsDelayMs);
      if (options?.failSettingsGet) throw new CoreRpcError({ code: -32603, message: 'settings unreadable' });
      return { appearanceMode: appearance, themeId, seasonalPromptYear: promptYear };
    }
    if (method === 'settings.set') {
      if ('seasonalPromptYear' in params) {
        if (options?.failPromptYearWrite) throw new CoreRpcError({ code: -32603, message: 'settings.json not writable' });
        promptYear = params.seasonalPromptYear as number | null;
      }
      if (params.appearanceMode) appearance = params.appearanceMode as 'light' | 'dark' | 'system';
      if (params.themeId) themeId = params.themeId as 'default' | 'kiroween';
      return { appearanceMode: appearance, themeId, seasonalPromptYear: promptYear };
    }
    if (method === 'history.list') return { records: history };
    if (method === 'excluded.list') {
      const records = items
        .filter((i) => excludedIds.has(i.id))
        .map((i) => ({
          id: `ex-${i.id}`,
          normalizedPath: i.path,
          displayName: i.preferredTitle,
          clientID: i.clientId,
          clientName: i.clientName,
          category: i.category,
          isDirectory: i.isDirectory,
          excludedAt: '2026-11-26T10:00:00Z',
        }));
      return { records, statuses: Object.fromEntries(records.map((r) => [r.id, true])) };
    }
    if (method === 'disk.capacity') return { total: 500_000_000_000, available: 200_000_000_000 };
    if (method === 'scan.start') {
      const scanId = `scan-${++scanCount}`;
      currentScanId = scanId;
      selectedIds.clear();
      setTimeout(() => {
        notificationListener?.({
          jsonrpc: '2.0',
          method: 'scan.progress',
          params: {
            scanId,
            stage: 'analyzingCacheFiles',
            scannedFileCount: 3,
            cleanableBytes: 6144,
            clients: [
              {
                id: 'codex',
                name: 'Codex',
                symbolName: 'cpu',
                accentToken: 'codex',
                kind: 'builtInClient',
                state: 'measured',
                cleanableBytes: 6144,
                itemCount: 2,
              },
            ],
          },
        });
        notificationListener?.({
          jsonrpc: '2.0',
          method: 'scan.completed',
          params: {
            scanId,
            status: 'completed',
            reportRevision: 1,
            summary: {
              scannedAt: '2026-11-26T12:00:00Z',
              totalBuiltInProfilesCount: 31,
              detectedBuiltInClientsCount: 1,
              skippedProtectedCount: 0,
              totalSizeBytes: 6144,
              recommendedSizeBytes: 2048,
              reviewSuggestedSizeBytes: 4096,
              protectedSizeBytes: 8192,
              totalDiskFootprintBytes: 14336,
              totalItemCount: 2,
              totalRecommendedCount: 1,
              totalReviewSuggestedCount: 1,
              totalProtectedItemCount: 1,
              ...(options?.includeSafeBuckets
                ? {
                    safeBuckets: [
                      { category: 'temporary' as const, itemCount: 1, totalBytes: 2048, clientIds: ['codex'] },
                    ],
                    preservedSessionCount: 1,
                  }
                : {}),
            },
          },
        });
      }, options?.scanCompleteDelayMs ?? 0);
      return { scanId };
    }
    if (method === 'report.summary') {
      return {
        scannedAt: '2026-11-26T12:00:00Z',
        totalBuiltInProfilesCount: 31,
        detectedBuiltInClientsCount: 1,
        skippedProtectedCount: 0,
        totalSizeBytes: 6144,
        recommendedSizeBytes: 2048,
        reviewSuggestedSizeBytes: 4096,
        protectedSizeBytes: 8192,
        totalDiskFootprintBytes: 14336,
        totalItemCount: 2,
        totalRecommendedCount: 1,
        totalReviewSuggestedCount: 1,
        totalProtectedItemCount: 1,
        ...(options?.includeSafeBuckets
          ? {
              safeBuckets: [
                { category: 'temporary' as const, itemCount: 1, totalBytes: 2048, clientIds: ['codex'] },
              ],
              preservedSessionCount: 1,
            }
          : {}),
      };
    }
    if (method === 'clients.list') {
      return {
        clients: [
          {
            id: 'codex',
            name: 'Codex',
            symbolName: 'cpu',
            accentToken: 'codex',
            kind: 'builtInClient',
            itemCount: visibleItems().length,
            totalSizeBytes: 6144,
            recommendedSizeBytes: 2048,
            reviewSuggestedSizeBytes: 4096,
            protectedSizeBytes: 8192,
          },
        ],
      };
    }
    if (method === 'items.query') {
      const filterObj = (params.filter as { category?: string | null } | undefined) ?? undefined;
      const current = visibleItems().filter((i) => !filterObj?.category || i.category === filterObj.category);
      const recs = current.filter((i) => i.recommendation === 'recommended');
      const revs = current.filter((i) => i.recommendation === 'reviewSuggested');
      const risks = current.filter((i) => i.recommendation === 'notRecommended');
      const groups = [
        { recommendation: 'recommended', itemCount: recs.length, totalBytes: recs.reduce((s, i) => s + i.sizeBytes, 0), allBulkSelected: recs.length > 0 && recs.every((i) => selectedIds.has(i.id)) },
        { recommendation: 'reviewSuggested', itemCount: revs.length, totalBytes: revs.reduce((s, i) => s + i.sizeBytes, 0), allBulkSelected: revs.length > 0 && revs.every((i) => selectedIds.has(i.id)) },
        { recommendation: 'notRecommended', itemCount: risks.length, totalBytes: risks.reduce((s, i) => s + i.sizeBytes, 0), allBulkSelected: false },
      ].filter((g) => g.itemCount > 0);
      if (params.groupBy === 'project') {
        const projectGroups = current.length > 0
          ? [
              {
                projectId: 'workspace:/Users/test/ai-cleaner',
                name: 'ai-cleaner',
                workspacePath: '/Users/test/ai-cleaner',
                itemCount: current.length,
                totalBytes: current.reduce((s, i) => s + i.sizeBytes, 0),
                bulkSelectableCount: current.filter((i) => i.bulkSelectable && !i.hardProtectionReason).length,
                individualOnlyCount: 0,
                allBulkSelected:
                  current.some((i) => i.bulkSelectable && !i.hardProtectionReason) &&
                  current.filter((i) => i.bulkSelectable && !i.hardProtectionReason).every((i) => selectedIds.has(i.id)),
                isProtected: projectProtected,
              },
            ]
          : [];
        return { reportRevision: 1, total: current.length, groups, projectGroups, items: current };
      }
      return { reportRevision: 1, total: current.length, groups, items: current };
    }
    if (method === 'items.get') {
      const ids = (params.ids as string[]) ?? [];
      return { items: visibleItems().filter((i) => ids.includes(i.id)) };
    }
    if (method === 'selection.apply') {
      const op = params.op as string;
      if (op === 'clearAll') {
        selectedIds = new Set();
      } else if (op === 'selectSafeBuckets') {
        const categories = new Set((params.categories as string[]) ?? []);
        selectedIds = new Set(
          visibleItems()
            .filter(
              (i) =>
                i.recommendation === 'recommended' &&
                i.bulkSelectable &&
                !i.hardProtectionReason &&
                categories.has(i.category)
            )
            .map((i) => i.id)
        );
      } else if (op === 'selectRecommendedInScope') {
        selectedIds.add('item-rec-1');
      } else if (op === 'toggleProjectGroup') {
        if (selectedIds.has('item-sess-1')) selectedIds.delete('item-sess-1');
        else if (!projectProtected) selectedIds.add('item-sess-1');
      } else if (op === 'toggle') {
        for (const id of (params.itemIds as string[]) ?? []) {
          if (selectedIds.has(id)) selectedIds.delete(id);
          else selectedIds.add(id);
        }
      }
      return summaryOfSelection();
    }
    if (method === 'selection.confirmRisk') {
      selectedIds.add(params.itemId as string);
      return summaryOfSelection();
    }
    if (method === 'trash.preview') {
      const chosen = visibleItems().filter((i) => selectedIds.has(i.id));
      return {
        confirmationToken: 'TOK-123',
        totalBytes: chosen.reduce((s, i) => s + i.sizeBytes, 0),
        hasNotRecommended: chosen.some((i) => i.recommendation === 'notRecommended'),
        items: chosen,
      };
    }
    if (method === 'trash.execute') {
      const chosen = visibleItems().filter((i) => selectedIds.has(i.id));
      const freed = chosen.reduce((s, i) => s + i.sizeBytes, 0);
      selectedIds = new Set();
      const record: CleanupHistoryRecordDTO = {
        id: 'hist-1',
        timestamp: '2026-11-26T12:05:00Z',
        freedBytes: freed,
        trashedCount: chosen.length,
        clientBreakdown: [{ clientID: 'codex', clientName: 'Codex', freedBytes: freed, itemCount: chosen.length }],
        categoryBreakdown: [{ category: 'temporary', freedBytes: freed, itemCount: chosen.length }],
        sampleItemNames: chosen.map((c) => c.preferredTitle),
      };
      history = [record];
      return {
        result: {
          trashedItems: chosen.map((item) => ({ item, resultingTrashPath: '/Trash/x', trashedBytes: item.sizeBytes })),
          skippedProtectedItems: [],
          failedItems: [],
          trashedCount: chosen.length,
          freedBytes: freed,
          completedAt: record.timestamp,
        },
        reportRevision: 2,
        historyRecord: record,
      };
    }
    if (method === 'projectSpace.list') {
      return {
        projects: [
          {
            projectId: 'workspace:/Users/test/ai-cleaner',
            name: 'ai-cleaner',
            workspacePath: '/Users/test/ai-cleaner',
            identifiedBytes: 4096,
            recommendedBytes: 4096,
            protection: projectProtected ? 'full' : 'none',
            isProjectProtected: projectProtected,
            spaceKind: 'workspace',
            clientIds: ['codex'],
            itemCount: 1,
            sessionCount: 1,
            taskWorkspaceCount: 0,
            worktreeCount: 0,
          },
        ],
      };
    }
    if (method === 'projects.list') {
      return {
        projects: [
          {
            projectId: 'workspace:/Users/test/ai-cleaner',
            name: 'ai-cleaner',
            workspacePath: '/Users/test/ai-cleaner',
            sessionCount: 1,
            sizeBytes: 4096,
            isProtected: projectProtected,
          },
        ],
      };
    }
    if (method === 'projects.sessions') {
      const sess = visibleItems().filter((i) => i.id === 'item-sess-1');
      return { reportRevision: 1, total: sess.length, groups: [], items: sess };
    }
    if (method === 'projects.setProtection') {
      projectProtected = Boolean(params.enabled);
      return { isProtected: projectProtected };
    }
    if (method === 'plugins.list' || method === 'plugins.reload') {
      return { plugins: options?.plugins ?? [] };
    }
    return {};
  });

  const transport: CoreTransport = {
    request: request as CoreTransport['request'],
    onNotification: (cb) => {
      notificationListener = cb;
      return () => {
        notificationListener = null;
      };
    },
    onMenuAction: (cb) => {
      menuListener = cb;
      return () => {
        menuListener = null;
      };
    },
    revealScanItem: vi.fn(async () => {}),
    revealWorkspacePath: vi.fn(async () => {}),
    revealExcludedItem: vi.fn(async () => {}),
    revealInventoryItem: vi.fn(async () => {}),
    pickDirectory: vi.fn(async () => null),
    getHostPlatform: vi.fn(async () => platform),
    setWindowScheme: vi.fn(async () => {}),
  };

  return {
    transport,
    request,
    loseScan: () => { currentScanId = null; },
    scanNotFound,
    triggerMenu: (a: MenuActionId) => menuListener?.(a),
  };
}

describe('App integration with CoreClient', () => {
  it('opens Worktree scan folders from Project Space before the first scan', async () => {
    const { transport } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(await screen.findByRole('button', { name: '项目空间' }));
    const openWorktrees = await screen.findByRole('button', { name: '全部 Worktree' }, { timeout: 5000 });
    expect(screen.getByTestId('detail-view')).toHaveAttribute('data-view', 'projectSpace');
    fireEvent.click(openWorktrees);
    fireEvent.click(await screen.findByTestId('worktrees-scan-folders-btn', undefined, { timeout: 5000 }));
    expect(screen.getByTestId('worktrees-scan-folders-popover')).toBeVisible();
  });

  it('syncs Worktree selection between Project Space and All Worktrees and updates selection on protection toggle', async () => {
    const wtItem: CleanableItemDTO = {
      id: 'cursor::/Users/test/.cursor/worktrees/task-wt',
      clientId: 'cursor',
      clientName: 'Cursor',
      ruleId: 'cursor-worktrees',
      displayName: 'ai-cleaner / task-wt',
      preferredTitle: 'ai-cleaner / task-wt',
      fileName: 'task-wt',
      path: '/Users/test/.cursor/worktrees/task-wt',
      category: 'sessions',
      recommendation: 'reviewSuggested',
      safetyNote: '干净的工作树',
      requiresIndividualSelection: true,
      bulkSelectable: false,
      selected: false,
      isRecentlyModified: false,
      isSessionArtifact: false,
      isWorktree: true,
      projectSpaceKind: 'worktree',
      isDirectory: true,
      isCustom: false,
      sizeBytes: 10_000,
      fileCount: 5,
      modifiedAt: '2026-12-01T10:00:00Z',
    };
    const codexSession: CleanableItemDTO = {
      id: 'codex::/Users/test/.codex/sessions/s1.jsonl',
      clientId: 'codex',
      clientName: 'Codex',
      ruleId: 'codex-sessions',
      displayName: 'Fix project view',
      preferredTitle: 'Fix project view',
      fileName: 's1.jsonl',
      path: '/Users/test/.codex/sessions/s1.jsonl',
      category: 'sessions',
      recommendation: 'recommended',
      safetyNote: '会话记录',
      requiresIndividualSelection: false,
      bulkSelectable: true,
      selected: false,
      isRecentlyModified: false,
      isSessionArtifact: false,
      projectSpaceKind: 'session',
      isDirectory: false,
      isCustom: false,
      sizeBytes: 2_000,
      fileCount: 1,
      modifiedAt: '2026-12-02T10:00:00Z',
    };

    let selected = new Set<string>();
    let projectProtected = false;
    let rev = 1;
    let selRev = 1;
    let notify: ((n: CoreNotification) => void) | null = null;
    const projectId = 'git:/Users/test/code/ai-cleaner/.git';

    const currentItems = () =>
      [codexSession, wtItem].map((item) => ({
        ...item,
        selected: selected.has(item.id),
        hardProtectionReason: projectProtected ? '所属项目已受保护' : undefined,
      }));

    const selSummary = () => {
      const chosen = currentItems().filter((i) => i.selected && !i.hardProtectionReason);
      return {
        selectionRevision: selRev,
        selectedCount: chosen.length,
        selectedBytes: chosen.reduce((s, i) => s + i.sizeBytes, 0),
        hasNotRecommended: false,
      };
    };

    const transport: CoreTransport = {
      request: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'core.handshake') {
          return { protocolVersion: '1.0', coreVersion: '2.0', platform: 'macos', capabilities: [] };
        }
        if (method === 'settings.get') return { appearanceMode: 'system', themeId: 'default', seasonalPromptYear: null };
        if (method === 'disk.capacity') return { available: false };
        if (method === 'history.list') return { records: [] };
        if (method === 'excluded.list') return { records: [], statuses: {} };
        if (method === 'repoRoots.list') return { roots: [], statuses: {} };
        if (method === 'plugins.list') return { plugins: [] };
        if (method === 'scan.start') {
          setTimeout(() => {
            notify?.({
              jsonrpc: '2.0',
              method: 'scan.completed',
              params: {
                scanId: 'scan-ps',
                status: 'completed',
                reportRevision: rev,
                summary: {
                  scannedAt: '2026-12-03T10:00:00Z',
                  totalBuiltInProfilesCount: 41,
                  detectedBuiltInClientsCount: 2,
                  skippedProtectedCount: 0,
                  totalSizeBytes: 12_000,
                  recommendedSizeBytes: 2_000,
                  reviewSuggestedSizeBytes: 10_000,
                  protectedSizeBytes: 0,
                  totalDiskFootprintBytes: 12_000,
                  totalItemCount: 2,
                  totalRecommendedCount: 1,
                  totalReviewSuggestedCount: 1,
                  totalProtectedItemCount: 0,
                  worktreeCount: 1,
                  worktreeSizeBytes: 10_000,
                },
              },
            });
          }, 0);
          return { scanId: 'scan-ps' };
        }
        if (method === 'report.summary') {
          return {
            scannedAt: '2026-12-03T10:00:00Z',
            totalBuiltInProfilesCount: 41,
            detectedBuiltInClientsCount: 2,
            skippedProtectedCount: 0,
            totalSizeBytes: 12_000,
            recommendedSizeBytes: 2_000,
            reviewSuggestedSizeBytes: 10_000,
            protectedSizeBytes: 0,
            totalDiskFootprintBytes: 12_000,
            totalItemCount: 2,
            totalRecommendedCount: 1,
            totalReviewSuggestedCount: 1,
            totalProtectedItemCount: 0,
            worktreeCount: 1,
            worktreeSizeBytes: 10_000,
          };
        }
        if (method === 'clients.list') return { clients: [] };
        if (method === 'projectSpace.list') {
          return {
            projects: [
              {
                projectId,
                name: 'ai-cleaner',
                workspacePath: '/Users/test/code/ai-cleaner',
                identifiedBytes: 12_000,
                recommendedBytes: projectProtected ? 0 : 2_000,
                protection: projectProtected ? 'full' : 'partial',
                isProjectProtected: projectProtected,
              },
            ],
          };
        }
        if (method === 'projectSpace.setProtection') {
          projectProtected = Boolean(params.enabled);
          rev += 1;
          if (projectProtected) {
            selected = new Set();
            selRev += 1;
          }
          return { reportRevision: rev, selection: selSummary() };
        }
        if (method === 'items.query') {
          const scope = params.scope as { kind?: string } | undefined;
          const list = scope?.kind === 'worktrees'
            ? currentItems().filter((i) => i.isWorktree)
            : currentItems();
          return { reportRevision: rev, total: list.length, groups: [], items: list };
        }
        if (method === 'selection.apply') {
          const ids = (params.itemIds as string[]) ?? [];
          for (const id of ids) {
            if (selected.has(id)) selected.delete(id);
            else selected.add(id);
          }
          selRev += 1;
          return selSummary();
        }
        if (method === 'trash.preview') {
          const chosen = currentItems().filter((i) => i.selected);
          return {
            confirmationToken: 'tok-ps',
            totalBytes: chosen.reduce((s, i) => s + i.sizeBytes, 0),
            hasNotRecommended: false,
            items: chosen,
          };
        }
        return {};
      }) as CoreTransport['request'],
      onNotification: (cb) => { notify = cb; return () => { notify = null; }; },
      onMenuAction: () => () => {},
      revealScanItem: vi.fn(async () => {}),
    revealWorkspacePath: vi.fn(async () => {}),
      revealExcludedItem: vi.fn(async () => {}),
      revealInventoryItem: vi.fn(async () => {}),
      pickDirectory: vi.fn(async () => null),
      getHostPlatform: vi.fn(async () => 'macos' as const),
      setWindowScheme: vi.fn(async () => {}),
    };

    render(<App client={new CoreClient(transport)} />);

    // Open Project Space and run scan -> switches to Space Overview scanning view
    fireEvent.click(await screen.findByTestId('nav-project-space'));
    fireEvent.click(await screen.findByTestId('project-space-start-scan-btn'));
    await waitFor(() => expect(screen.getByTestId('nav-all-clients')).toHaveClass('selected'));

    // Return to Project Space to verify project row with partial badge and toggle expand/collapse
    fireEvent.click(screen.getByTestId('nav-project-space'));
    const projectRow = await screen.findByTestId(`project-space-row-${projectId}`);
    expect(screen.getByTestId('project-space-partial-badge')).toBeVisible();
    expect(screen.queryByTestId('project-space-detail')).not.toBeInTheDocument();

    // Expand and collapse, then expand again to inspect items
    fireEvent.click(projectRow);
    const wtRow = await screen.findByTestId(`project-space-item-${wtItem.id}`);
    fireEvent.click(projectRow);
    expect(screen.queryByTestId('project-space-detail')).not.toBeInTheDocument();
    fireEvent.click(projectRow);
    const expandedWtRow = await screen.findByTestId(`project-space-item-${wtItem.id}`);
    const wtCheckbox = expandedWtRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(wtRow).toBeTruthy();
    expect(wtCheckbox.checked).toBe(false);

    // Check Worktree in Project Space detail -> switch to All Worktrees -> same item stays checked
    fireEvent.click(wtCheckbox);
    await waitFor(() => expect(screen.getByTestId('selection-count')).toHaveTextContent('1'));

    fireEvent.click(screen.getByTestId('project-space-all-worktrees-btn'));
    await screen.findByTestId('worktrees-view');
    await waitFor(() => {
      expect(screen.getByTestId(`worktree-check-${wtItem.id}`)).toHaveAttribute('aria-pressed', 'true');
    });

    // Open Trash preview -> Worktree listed exactly once
    fireEvent.click(screen.getByTestId('open-trash-confirm-btn'));
    const modal = await screen.findByTestId('trash-confirm-modal');
    expect(modal).toHaveTextContent('ai-cleaner / task-wt');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    // Return to Project Space -> expand project -> enable project protection -> clears selection dock
    fireEvent.click(screen.getByTestId('worktrees-back-to-project-space-btn'));
    fireEvent.click(await screen.findByTestId(`project-space-row-${projectId}`));
    fireEvent.click(await screen.findByTestId('project-space-toggle-protection-btn'));
    await waitFor(() => expect(screen.getByTestId('project-space-full-badge')).toBeVisible());
    await waitFor(() => expect(screen.queryByTestId('selection-dock')).not.toBeInTheDocument());
  });

  it('mounts extension actions and pages and returns to the overview when scanning', async () => {
    const { transport, triggerMenu } = createMockTransport();
    const client = new CoreClient(transport);
    const Vault = () => <h1>Session Vault</h1>;
    const extensions = {
      pages: [{ id: 'vault', label: () => 'Vault', Component: Vault }],
      ToolbarAction: () => <button type="button">Open archive</button>,
    };
    const { rerender } = render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId('disk-usage-footer')).toHaveTextContent('500 GB'));
    expect(screen.queryByRole('button', { name: 'Vault' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open archive' })).not.toBeInTheDocument();
    rerender(<App client={client} extensions={extensions} />);
    expect(screen.getByRole('button', { name: 'Open archive' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Vault' }));
    expect(screen.getByRole('heading', { name: 'Session Vault' })).toBeVisible();
    await act(async () => triggerMenu('scan.start'));
    expect(screen.getByTestId('detail-view')).toHaveAttribute('data-view', 'allClients');
    expect(screen.queryByRole('heading', { name: 'Session Vault' })).not.toBeInTheDocument();
    await screen.findByTestId('item-list-view');
  });

  it('shows reinstall banner when handshake returns PROTOCOL_VERSION_MISMATCH (-32000)', async () => {
    const { transport } = createMockTransport({ failHandshake: true });
    render(<App client={new CoreClient(transport)} />);

    const banner = await screen.findByTestId('error-banner');
    expect(banner).toHaveTextContent('安装不完整');
  });

  it('runs scan -> select recommended -> preview -> execute -> celebration -> history & theme panel', async () => {
    const { transport, request } = createMockTransport({ platform: 'windows' });
    render(<App client={new CoreClient(transport)} />);

    // Disk footer rendered
    await waitFor(() => {
      expect(screen.getByTestId('disk-usage-footer')).toHaveTextContent('500 GB');
    });

    // Click Start Scan
    fireEvent.click(screen.getByTestId('start-scan-button'));

    // Space overview appears after scan completes (no Return-to-Scan button, options menu omits clear selection items)
    await screen.findByTestId('item-list-view');
    expect(screen.getByTestId('dashboard-title')).toHaveTextContent('空间总览');
    expect(screen.queryByTestId('return-to-idle-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('control-options-btn'));
    const optionsMenu = screen.getByTestId('control-options-menu');
    expect(optionsMenu).not.toHaveTextContent('清空当前可见选择');
    expect(optionsMenu).not.toHaveTextContent('清空全部选择');
    fireEvent.keyDown(window, { key: 'Escape' });

    // Select recommended items via Hero button
    fireEvent.click(screen.getByTestId('select-recommended-btn'));
    const dock = await screen.findByTestId('selection-dock');
    expect(dock).toHaveTextContent('已选 1 项');
    expect(dock).toHaveTextContent('回收站');

    // Open trash confirmation modal and execute
    fireEvent.click(screen.getByTestId('open-trash-confirm-btn'));
    await screen.findByTestId('trash-confirm-modal');
    fireEvent.click(screen.getByTestId('confirm-trash-execute-btn'));

    // Celebration pill appears
    const resultPill = await screen.findByTestId('cleanup-result-pill');
    expect(resultPill).toHaveTextContent('已移入回收站');

    // Navigate to History and verify KPI updated & direct clear button opens confirmation modal
    fireEvent.click(screen.getByTestId('nav-history'));
    await screen.findByTestId('cleanup-history-view');
    expect(screen.getByTestId('history-kpi-total')).toHaveTextContent('2.05 KB');
    expect(screen.queryByTestId('history-options-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('history-clear-btn')).toBeInTheDocument();

    // Saved appearance (light) is applied once at startup, then the toolbar picks the next registry option
    const appearanceButton = screen.getByTestId('toolbar-appearance');
    expect(appearanceButton).toHaveTextContent('浅色磨砂');
    expect(document.documentElement).toHaveAttribute('data-theme-key', 'light');
    expect(request.mock.calls.filter(([method]) => method === 'settings.get')).toHaveLength(1);
    expect(appearanceButton).toHaveAttribute('aria-haspopup', 'dialog');
    expect(appearanceButton).toHaveAttribute('aria-expanded', 'false');

    // Open the theme panel and pick 深色极光: applied at once, persisted, and the panel closes
    fireEvent.click(appearanceButton);
    expect(appearanceButton).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('theme-option-light')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('theme-option-dark'));
    // 选择主题时面板同步卸载，不播放退出动画，避免被拍进过渡快照。
    expect(screen.queryByTestId('theme-panel')).not.toBeInTheDocument();
    expect(appearanceButton).toHaveAttribute('aria-expanded', 'false');
    expect(appearanceButton).toHaveTextContent('深色极光');
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    expect(document.documentElement).toHaveAttribute('data-theme-key', 'dark');
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith('settings.set', { themeId: 'default', appearanceMode: 'dark' });
    });

    // Pick Kiroween: the theme id changes while the appearance mode stays dark
    fireEvent.click(appearanceButton);
    expect(screen.getByTestId('theme-option-dark')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('theme-option-kiroween'));
    expect(screen.queryByTestId('theme-panel')).not.toBeInTheDocument();
    expect(appearanceButton).toHaveTextContent('Kiroween');
    expect(document.documentElement).toHaveAttribute('data-theme-key', 'kiroween');
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith('settings.set', { themeId: 'kiroween', appearanceMode: 'dark' });
    });
  });

  it('mounts kiroween decorations only while Kiroween is active', async () => {
    const { transport, request } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    const appearanceButton = screen.getByTestId('toolbar-appearance');
    await waitFor(() => expect(appearanceButton).toHaveTextContent('浅色磨砂'));
    expect(screen.queryByTestId('kiroween-decorations')).not.toBeInTheDocument();

    fireEvent.click(appearanceButton);
    fireEvent.click(screen.getByTestId('theme-option-kiroween'));
    expect(document.documentElement).toHaveAttribute('data-theme-key', 'kiroween');
    // 装饰层只在 Kiroween 生效时挂载（需求 6.7、6.12）
    expect(screen.getByTestId('kiroween-decorations')).toHaveAttribute('aria-hidden', 'true');
    expect(appearanceButton).toHaveTextContent('Kiroween');
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith('settings.set', { themeId: 'kiroween', appearanceMode: 'light' });
    });

    fireEvent.click(appearanceButton);
    fireEvent.click(screen.getByTestId('theme-option-dark'));
    expect(document.documentElement).toHaveAttribute('data-theme-key', 'dark');
    expect(screen.queryByTestId('kiroween-decorations')).not.toBeInTheDocument();
    expect(appearanceButton).toHaveTextContent('深色极光');
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith('settings.set', { themeId: 'default', appearanceMode: 'dark' });
    });
  });

  it('a panel card click calls selectTheme once with source panel and the card center as origin', async () => {
    const { transport } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    const appearanceButton = screen.getByTestId('toolbar-appearance');
    await waitFor(() => expect(appearanceButton).toHaveTextContent('浅色磨砂'));
    themeSpy.selectTheme.mockClear();

    fireEvent.click(appearanceButton);
    const card = screen.getByTestId('theme-option-dark');
    // jsdom 不做布局：给卡片一个确定的矩形，中心为 (160, 80)。
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 40, 120, 80));
    fireEvent.click(card);

    expect(themeSpy.selectTheme).toHaveBeenCalledOnce();
    expect(themeSpy.selectTheme).toHaveBeenCalledWith('dark', { source: 'panel', origin: { x: 160, y: 80 } });
    expect(document.documentElement).toHaveAttribute('data-theme-key', 'dark');
  });

  it('with Kiroween active, the toolbar panel leaves light, dark and system all unchecked', async () => {
    const { transport } = createMockTransport({ saved: { themeId: 'kiroween', appearanceMode: 'light' } });
    render(<App client={new CoreClient(transport)} />);

    const appearanceButton = screen.getByTestId('toolbar-appearance');
    await waitFor(() => expect(appearanceButton).toHaveTextContent('Kiroween'));
    fireEvent.click(appearanceButton);

    for (const choice of ['light', 'dark', 'system'] as const) {
      const card = screen.getByTestId(`theme-option-${choice}`);
      expect(card).toHaveAttribute('aria-checked', 'false');
      expect(card.querySelector('.theme-card-check')).toBeNull();
    }
    expect(screen.getByTestId('theme-option-kiroween')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { checked: true })).toBe(screen.getByTestId('theme-option-kiroween'));
  });

  it('clears expired results and selection and lets the user run a new scan', async () => {
    const { transport, request, loseScan } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(screen.getByTestId('start-scan-button'));
    fireEvent.click(await screen.findByTestId('select-recommended-btn'));
    await screen.findByTestId('selection-dock');
    await screen.findByTestId('nav-client-codex');

    let finishSelection!: () => void;
    request.mockImplementationOnce(() => new Promise((resolve) => {
      finishSelection = () => resolve({
        selectionRevision: 3,
        selectedCount: 1,
        selectedBytes: 2048,
        hasNotRecommended: false,
      });
    }));
    fireEvent.click(screen.getByTestId('select-recommended-btn'));
    await waitFor(() => expect(finishSelection).toBeDefined());

    loseScan();
    fireEvent.click(screen.getByTestId('cat-filter-temporary'));
    expect(await screen.findByTestId('error-banner')).toHaveTextContent('请重新扫描');
    expect(screen.getByTestId('scan-ready-hero')).toBeVisible();
    expect(screen.queryByTestId('nav-client-codex')).not.toBeInTheDocument();
    await act(async () => finishSelection());
    await waitFor(() => {
      expect(screen.queryByTestId('selection-dock')).not.toBeInTheDocument();
    });
    expect(request.mock.calls.filter(([method]) => method === 'scan.start')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('start-scan-button'));
    await screen.findByTestId('nav-client-codex');
    expect(screen.queryByTestId('error-banner')).not.toBeInTheDocument();
  });

  it('ignores a missing-scan reply for the previous scan after a new one completes', async () => {
    const { transport, request, scanNotFound } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(screen.getByTestId('start-scan-button'));
    await screen.findByTestId('nav-client-codex');
    const selectRecommendedBtn = await screen.findByTestId('select-recommended-btn');

    let rejectOldSelection!: (error: CoreRpcError) => void;
    request.mockImplementationOnce(() => new Promise((_, reject) => { rejectOldSelection = reject; }));
    fireEvent.click(selectRecommendedBtn);
    await waitFor(() => expect(rejectOldSelection).toBeDefined());
    fireEvent.click(screen.getByTestId('toolbar-scan'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('clients.list', { scanId: 'scan-2' }));
    await screen.findByTestId('nav-client-codex');

    await act(async () => rejectOldSelection(scanNotFound));
    expect(screen.getByTestId('nav-client-codex')).toBeVisible();
    expect(screen.queryByTestId('error-banner')).not.toBeInTheDocument();
  });

  it('bridges single-client project sessions button into Project Space pre-filtered to that client', async () => {
    const { transport } = createMockTransport({ platform: 'macos' });
    render(<App client={new CoreClient(transport)} />);

    await act(async () => {
      fireEvent.keyDown(window, { key: 'r', metaKey: true });
    });

    await screen.findByTestId('nav-client-codex');
    fireEvent.click(screen.getByTestId('nav-client-codex'));
    fireEvent.click(await screen.findByTestId('open-project-sessions-btn'));

    await screen.findByTestId('project-space-view');
    const clientSelect = await screen.findByTestId('project-space-client-select');
    expect(clientSelect).toHaveTextContent('Codex');
    expect(screen.getByTestId('project-space-client-filter-chip')).toBeInTheDocument();
  });

  it('offers a 分类 group in the options menu that shares the category filter with the segmented control (11.3)', async () => {
    const { transport, request } = createMockTransport({ platform: 'macos' });
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(screen.getByTestId('start-scan-button'));
    await screen.findByTestId('item-list-view');
    fireEvent.click(screen.getByTestId('nav-client-codex'));

    // “项目会话”收起为仅图标时仍保留可访问名称与提示
    const projects = await screen.findByTestId('open-project-sessions-btn');
    expect(projects).toHaveAccessibleName('项目会话');
    expect(projects).toHaveAttribute('title', '查看当前客户端的项目会话');

    fireEvent.click(screen.getByTestId('control-options-btn'));
    const group = within(screen.getByTestId('control-options-menu')).getByRole('group', { name: '分类' });
    expect(group).toHaveClass('control-menu-category');
    expect(within(group).getByTestId('menu-cat-filter-all')).toHaveTextContent('✓');

    fireEvent.click(within(group).getByTestId('menu-cat-filter-cache'));
    await waitFor(() => expect(screen.queryByTestId('control-options-menu')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('cat-filter-cache')).toHaveClass('active'));
    expect(screen.getByTestId('cat-filter-all')).not.toHaveClass('active');
    expect(
      request.mock.calls.some(
        ([method, params]) =>
          method === 'items.query' && (params as { filter?: { category?: string } })?.filter?.category === 'cache'
      )
    ).toBe(true);

    // 菜单分组与分段控件读取同一个已选分类
    fireEvent.click(screen.getByTestId('control-options-btn'));
    expect(screen.getByTestId('menu-cat-filter-cache')).toHaveTextContent('✓');
    expect(screen.getByTestId('menu-cat-filter-all')).not.toHaveTextContent('✓');
  });

  it('offers the Other filter for rules that use the custom category inside the options menu', async () => {
    const { transport } = createMockTransport({ platform: 'macos' });
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(await screen.findByTestId('start-scan-button'));
    await screen.findByTestId('item-list-view');

    expect(screen.queryByTestId('cat-filter-custom')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('control-options-btn'));
    expect(screen.getByTestId('menu-more-cat-filter-custom')).toHaveTextContent('其他');
    expect(screen.getByTestId('menu-cat-filter-custom')).toHaveTextContent('其他');
  });

  it('remounts the detail view container with the enter animation on each sidebar view change only', async () => {
    const { transport } = createMockTransport({ platform: 'macos' });
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(screen.getByTestId('start-scan-button'));
    await screen.findByTestId('item-list-view');
    const overview = screen.getByTestId('detail-view');
    expect(overview).toHaveClass('detail-view', 'motion-view-enter');
    expect(overview).toHaveAttribute('data-view', 'allClients');

    // 筛选（搜索）变化不属于视图切换：容器保持同一节点，不重播进入动画。
    fireEvent.change(screen.getByTestId('items-search-input'), { target: { value: 'cache' } });
    expect(screen.getByTestId('detail-view')).toBe(overview);

    fireEvent.click(screen.getByTestId('nav-history'));
    await screen.findByTestId('cleanup-history-view');
    const history = screen.getByTestId('detail-view');
    expect(history).not.toBe(overview);
    expect(history).toHaveClass('motion-view-enter');
    expect(history).toHaveAttribute('data-view', 'history');

    fireEvent.click(screen.getByTestId('nav-excluded'));
    await screen.findByTestId('excluded-items-view');
    expect(screen.getByTestId('detail-view')).not.toBe(history);
    expect(screen.getByTestId('detail-view')).toHaveAttribute('data-view', 'excluded');
  });
});

/**
 * 与 `main.tsx` 相同的启动链：`bootTheme(core)` 完成后才渲染 `<App client={core} boot={…} />`。
 * 使用假计时器控制握手与 `settings.get` 的返回时机（需求 5.14–5.16、3.13）。
 */
describe('boot chain: bootTheme → App', () => {
  const root = document.documentElement;
  const SAVED_KIROWEEN = { themeId: 'kiroween', appearanceMode: 'dark' } as const;

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    delete root.dataset.themeKey;
    delete root.dataset.theme;
    delete root.dataset.platform;
  });

  function startBoot(options: MockTransportOptions) {
    const { transport, request } = createMockTransport({ platform: 'windows', ...options });
    const core = new CoreClient(transport);
    const state: { result: BootThemeResult | null } = { result: null };
    void bootTheme(core).then((result) => (state.result = result));
    const calls = (method: string) => request.mock.calls.filter(([m]) => m === method).length;
    const mount = async () => {
      expect(state.result).not.toBeNull();
      render(<App client={core} boot={state.result!} />);
      await act(() => vi.advanceTimersByTimeAsync(0));
    };
    return { state, calls, mount };
  }

  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('settings at 10 ms: saved Kiroween is on the root before render, never re-applied or written back', async () => {
    const { state, calls, mount } = startBoot({ saved: SAVED_KIROWEEN, settingsDelayMs: 10 });
    await advance(9);
    expect(state.result).toBeNull();
    await advance(1);
    expect(state.result?.bootFallback).toBe(false);
    expect(root).toHaveAttribute('data-theme-key', 'kiroween');

    // 从渲染开始记录 data-theme-key 的每次写入：旧值都应是 kiroween，即没有经过任何其他主题。
    // 回调会在微任务中取走记录，因此在回调中累积，读取时再用 takeRecords 取走尚未投递的部分。
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme-key'], attributeOldValue: true });
    await mount();
    await advance(2000);
    const oldValues = records.concat(observer.takeRecords()).map((record) => record.oldValue);
    observer.disconnect();
    expect(oldValues.every((value) => value === 'kiroween')).toBe(true);
    expect(root).toHaveAttribute('data-theme-key', 'kiroween');
    expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('Kiroween');
    expect(calls('settings.get')).toBe(1);
    expect(calls('settings.set')).toBe(0);
  });

  it('settings at 1500 ms: default + system at 1000 ms, then the saved theme via the controller without settings.set', async () => {
    const { state, calls, mount } = startBoot({ saved: SAVED_KIROWEEN, settingsDelayMs: 1500 });
    await advance(1000);
    expect(state.result).toBeNull();
    await advance(1);
    expect(state.result?.bootFallback).toBe(true);
    await mount();
    expect(root).toHaveAttribute('data-theme-key', 'light');
    expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('跟随系统');

    await advance(500);
    expect(root).toHaveAttribute('data-theme-key', 'kiroween');
    expect(root).toHaveAttribute('data-theme', 'dark');
    expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('Kiroween');
    expect(calls('settings.get')).toBe(1);
    expect(calls('settings.set')).toBe(0);
  });

  it('settings never return: stays on default + system', async () => {
    const { state, calls, mount } = startBoot({ saved: SAVED_KIROWEEN, settingsDelayMs: null });
    await advance(1001);
    expect(state.result?.bootFallback).toBe(true);
    await mount();
    await advance(10_000);
    expect(root).toHaveAttribute('data-theme-key', 'light');
    expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('跟随系统');
    expect(calls('settings.set')).toBe(0);
  });

  it('settings read rejected: falls back before the timeout and stays there', async () => {
    const { state, calls, mount } = startBoot({ saved: SAVED_KIROWEEN, settingsDelayMs: 10, failSettingsGet: true });
    await advance(10);
    expect(state.result?.bootFallback).toBe(true);
    await mount();
    await advance(2000);
    expect(root).toHaveAttribute('data-theme-key', 'light');
    expect(calls('settings.set')).toBe(0);
  });

  it('hung handshake: the app still renders at 1000 ms on default + system', async () => {
    const { state, mount } = startBoot({ saved: SAVED_KIROWEEN, handshakeDelayMs: null });
    await advance(1000);
    expect(state.result).toBeNull();
    await advance(1);
    expect(state.result).toMatchObject({ bootFallback: true, platform: null });
    await mount();
    expect(root).toHaveAttribute('data-theme-key', 'light');
    expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('跟随系统');
  });

  it('hung handshake on Windows: App starts from the early UA platform guess, not macOS', async () => {
    // public/boot-platform.js 在首帧前按 UA 写入的预判。
    root.dataset.platform = 'windows';
    // 记录每次写入前的旧值：配合最终值，可确认从未经过 macos。
    // 回调会在微任务中取走记录，因此在回调中累积。
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(root, { attributes: true, attributeFilter: ['data-platform'], attributeOldValue: true });
    const { state, mount } = startBoot({ saved: SAVED_KIROWEEN, handshakeDelayMs: null });
    await advance(1001);
    expect(state.result).toMatchObject({ bootFallback: true, platform: 'windows' });
    await mount();
    await advance(0);
    const oldValues = records.concat(observer.takeRecords()).map((record) => record.oldValue);
    observer.disconnect();
    expect(root).toHaveAttribute('data-platform', 'windows');
    expect(oldValues.every((value) => value === 'windows')).toBe(true);
  });

  it('slow handshake (1200 ms): falls back at 1000 ms, then applies saved settings and the real platform', async () => {
    const { state, calls, mount } = startBoot({ saved: SAVED_KIROWEEN, handshakeDelayMs: 1200, settingsDelayMs: 10 });
    await advance(1001);
    expect(state.result?.bootFallback).toBe(true);
    await mount();
    expect(root).toHaveAttribute('data-theme-key', 'light');

    await advance(210);
    expect(root).toHaveAttribute('data-theme-key', 'kiroween');
    expect(root).toHaveAttribute('data-platform', 'windows');
    expect(calls('core.handshake')).toBe(1);
    expect(calls('settings.get')).toBe(1);
    expect(calls('settings.set')).toBe(0);
  });

  it('handshake failure: falls back and App still shows the reinstall banner', async () => {
    const { state, calls, mount } = startBoot({ failHandshake: true });
    await advance(0);
    expect(state.result).toMatchObject({ bootFallback: true, platform: null });
    await mount();
    expect(screen.getByTestId('error-banner')).toHaveTextContent('安装不完整');
    expect(calls('core.handshake')).toBe(1);
    expect(calls('settings.get')).toBe(0);
  });
});

/**
 * 季节邀请端到端（需求 7.1–7.14、12.6）：只伪造 `Date`，计时器保持真实，
 * App 内的 ThemeProvider 用 `new Date()` 读取启动日期。
 */
describe('seasonal invitation through the App', () => {
  const root = document.documentElement;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    themeSpy.selectTheme.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete root.dataset.themeKey;
    delete root.dataset.theme;
  });

  const promptYearWrites = (request: ReturnType<typeof createMockTransport>['request']) =>
    request.mock.calls.filter(([method, params]) => method === 'settings.set' && params && 'seasonalPromptYear' in params);

  /** 等到已保存设置（同一次读取也给出 seasonalPromptYear）被应用。 */
  async function mountAt(date: Date, options?: MockTransportOptions, expectedLabel = '浅色磨砂') {
    vi.setSystemTime(date);
    const mock = createMockTransport(options);
    render(<App client={new CoreClient(mock.transport)} />);
    await waitFor(() => expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent(expectedLabel));
    await act(async () => {});
    return mock;
  }

  it.each([
    ['10 月 24 日', new Date(2026, 9, 24, 23, 59), false],
    ['10 月 25 日', new Date(2026, 9, 25, 0, 0), true],
    ['12 月 15 日', new Date(2026, 11, 15, 23, 59), true],
    ['12 月 16 日', new Date(2026, 11, 16, 0, 0), false],
  ])('boundary %s: dialog shown = %s, and the shown year is recorded once', async (_label, date, shown) => {
    const { request } = await mountAt(date);
    if (shown) {
      expect(await screen.findByRole('dialog')).toHaveAccessibleName('Kiroween 来了');
      expect(promptYearWrites(request)).toEqual([['settings.set', { seasonalPromptYear: 2026 }]]);
    } else {
      expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument();
      expect(promptYearWrites(request)).toHaveLength(0);
    }
  });

  it('a previous year record shows the invitation again', async () => {
    const again = await mountAt(new Date(2027, 10, 1, 12), { seasonalPromptYear: 2026 });
    await screen.findByTestId('seasonal-invitation-dialog');
    expect(promptYearWrites(again.request)).toEqual([['settings.set', { seasonalPromptYear: 2027 }]]);
  });

  it('this year already shown: no dialog', async () => {
    const { request } = await mountAt(new Date(2026, 10, 1, 12), { seasonalPromptYear: 2026 });
    expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument();
    expect(promptYearWrites(request)).toHaveLength(0);
  });

  it('defers during a scan and still shows after the scan ends past the season', async () => {
    vi.setSystemTime(new Date(2026, 11, 15, 23, 59));
    const { transport, request } = createMockTransport({ settingsDelayMs: 50, scanCompleteDelayMs: 200 });
    render(<App client={new CoreClient(transport)} />);
    fireEvent.click(await screen.findByTestId('start-scan-button'));

    // 设置已到达（邀请 pending），扫描仍在进行：不显示、不记录。
    await waitFor(() => expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('浅色磨砂'));
    await act(async () => {});
    expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument();
    expect(promptYearWrites(request)).toHaveLength(0);

    // 扫描结束前季节已过去。
    vi.setSystemTime(new Date(2026, 11, 16, 0, 1));
    await screen.findByTestId('item-list-view', {}, { timeout: 3000 });
    await screen.findByTestId('seasonal-invitation-dialog');
    expect(promptYearWrites(request)).toEqual([['settings.set', { seasonalPromptYear: 2026 }]]);
  });

  it('a failed "shown" write: after closing, the dialog does not come back this run', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { request } = await mountAt(new Date(2026, 10, 1, 12), { failPromptYearWrite: true });
    await screen.findByTestId('seasonal-invitation-dialog');
    expect(promptYearWrites(request)).toHaveLength(1);

    fireEvent.click(screen.getByTestId('seasonal-invitation-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument());

    // 一次扫描（busy 开 → 关）不会让邀请重新出现。
    fireEvent.click(screen.getByTestId('start-scan-button'));
    await screen.findByTestId('item-list-view');
    await act(async () => {});
    expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument();
    expect(promptYearWrites(request)).toHaveLength(1);
  });

  it('Kiroween already active: no dialog in season', async () => {
    const { request } = await mountAt(
      new Date(2026, 10, 1, 12),
      { saved: { themeId: 'kiroween', appearanceMode: 'light' } },
      'Kiroween',
    );
    expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument();
    expect(promptYearWrites(request)).toHaveLength(0);
  });

  it('outside the season Kiroween is still selectable from the panel', async () => {
    const { request } = await mountAt(new Date(2026, 6, 1, 12));
    expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('toolbar-appearance'));
    fireEvent.click(screen.getByTestId('theme-option-kiroween'));
    expect(root).toHaveAttribute('data-theme-key', 'kiroween');
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith('settings.set', { themeId: 'kiroween', appearanceMode: 'light' });
    });

    fireEvent.click(screen.getByTestId('toolbar-appearance'));
    fireEvent.click(screen.getByTestId('theme-option-light'));
    expect(root).toHaveAttribute('data-theme-key', 'light');
    fireEvent.click(screen.getByTestId('toolbar-appearance'));
    fireEvent.click(screen.getByTestId('theme-option-kiroween'));
    expect(root).toHaveAttribute('data-theme-key', 'kiroween');
    expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('Kiroween');
  });

  it('试用 Kiroween switches to Kiroween through the invitation path and persists it', async () => {
    const { request } = await mountAt(new Date(2026, 10, 1, 12));
    const accept = await screen.findByTestId('seasonal-invitation-accept');
    await waitFor(() => expect(accept).toHaveFocus());
    fireEvent.click(accept);

    expect(root).toHaveAttribute('data-theme-key', 'kiroween');
    expect(screen.getByTestId('toolbar-appearance')).toHaveTextContent('Kiroween');
    // 走控制器的 acceptInvitation（来源 invitation），而不是面板的 selectTheme。
    expect(themeSpy.selectTheme).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith('settings.set', { themeId: 'kiroween', appearanceMode: 'light' });
    });
    await waitFor(() => expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument());
  });

  it('Esc (same as 关闭) keeps the theme and returns focus to the previously focused element', async () => {
    vi.setSystemTime(new Date(2026, 10, 1, 12));
    const { transport, request } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);
    const appearanceButton = screen.getByTestId('toolbar-appearance');
    appearanceButton.focus();

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const accept = screen.getByTestId('seasonal-invitation-accept');
    await waitFor(() => expect(accept).toHaveFocus());

    fireEvent.keyDown(accept, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('seasonal-invitation-dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(appearanceButton).toHaveFocus());
    expect(root).toHaveAttribute('data-theme-key', 'light');
    expect(request.mock.calls.some(([m, p]) => m === 'settings.set' && p && 'themeId' in p)).toBe(false);
  });
});

describe('Sessions default project grouping in ItemListView', () => {
  it('defaults to project grouping when switching to sessions, supports toggling to recommendation grouping, and toggles project bulk selection', async () => {
    const { transport, request } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(await screen.findByTestId('start-scan-button'));
    await screen.findByTestId('item-list-view');

    // Switch to 会话 category -> automatically queries with groupBy: 'project'
    fireEvent.click(screen.getByTestId('cat-filter-sessions'));
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        'items.query',
        expect.objectContaining({
          filter: expect.objectContaining({ category: 'sessions' }),
          groupBy: 'project',
        }),
      );
    });

    // Options menu shows 会话分组 and defaults to 按项目会话分组
    fireEvent.click(screen.getByTestId('control-options-btn'));
    const projectOption = screen.getByTestId('menu-session-group-project');
    const recOption = screen.getByTestId('menu-session-group-recommendation');
    expect(projectOption).toHaveTextContent('✓');
    expect(recOption).not.toHaveTextContent('✓');

    // Switch to 按清理建议 -> queries without groupBy: 'project'
    fireEvent.click(recOption);
    await waitFor(() => {
      const lastQuery = [...request.mock.calls].reverse().find(([m]) => m === 'items.query');
      expect(lastQuery?.[1]).not.toHaveProperty('groupBy');
    });

    // Switch back to 按项目会话分组 -> queries with groupBy: 'project' again
    fireEvent.click(screen.getByTestId('control-options-btn'));
    fireEvent.click(screen.getByTestId('menu-session-group-project'));
    await waitFor(() => {
      const lastQuery = [...request.mock.calls].reverse().find(([m]) => m === 'items.query');
      expect(lastQuery?.[1]).toMatchObject({ groupBy: 'project' });
    });
  });
});

describe('更新提醒：列出当前版本与最新版本的差异', () => {
  beforeEach(() => {
    tauriInvoke.mockReset();
    tauriInvoke.mockResolvedValue(undefined);
  });

  it('列出当前 → 最新与中间版本的变更说明，确认后调用安装', async () => {
    let finishInstall!: () => void;
    tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'check_for_updates') {
        return {
          status: 'update-available',
          currentVersion: '1.0.2',
          version: '1.0.4',
          manualDownload: false,
          changelog: [
            { version: '1.0.3', notes: '修复后台闲置后扫描结果失效。' },
            { version: '1.0.4', notes: '更新提醒展示版本间变更。' },
          ],
        };
      }
      if (cmd === 'install_update') {
        return new Promise<void>((resolve) => {
          finishInstall = resolve;
        });
      }
      return undefined;
    });
    const { transport, triggerMenu } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    act(() => triggerMenu('app.checkForUpdates'));

    const modal = await screen.findByTestId('update-modal');
    const versionLine = within(modal).getByTestId('update-version-line');
    expect(versionLine).toHaveTextContent('1.0.2');
    expect(versionLine).toHaveTextContent('1.0.4');
    expect(within(modal).getByText('修复后台闲置后扫描结果失效。')).toBeVisible();
    expect(within(modal).getByText('更新提醒展示版本间变更。')).toBeVisible();
    expect(within(modal).getByText('本次更新')).toBeVisible();

    fireEvent.click(within(modal).getByTestId('install-update-btn'));
    await waitFor(() => expect(tauriInvoke).toHaveBeenCalledWith('install_update'));
    expect(within(modal).getByTestId('install-update-btn')).toHaveTextContent('安装中…');
    await act(async () => finishInstall());
  });

  it('已是最新版本时用 toast 提示当前版本号，不弹窗', async () => {
    tauriInvoke.mockResolvedValue({ status: 'up-to-date', currentVersion: '1.5.0' });
    const { transport, triggerMenu } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    act(() => triggerMenu('app.checkForUpdates'));

    expect(await screen.findByText('当前已是最新版本（v1.5.0）。')).toBeVisible();
    expect(screen.queryByTestId('update-modal')).not.toBeInTheDocument();
  });

  it('启动后延迟自动检查：发现新版本时静默弹窗，延迟内不发起请求', async () => {
    tauriInvoke.mockResolvedValue({
      status: 'update-available',
      currentVersion: '1.5.1',
      version: '1.6.0',
      manualDownload: false,
      changelog: [{ version: '1.6.0', notes: '启动时自动检查更新。' }],
    });
    const { transport } = createMockTransport();
    vi.useFakeTimers();
    try {
      render(<App client={new CoreClient(transport)} />);

      // 延迟窗口内不发起请求，也不弹任何更新界面。
      expect(tauriInvoke).not.toHaveBeenCalled();
      expect(screen.queryByTestId('update-modal')).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_UPDATE_CHECK_DELAY_MS);
      });

      expect(tauriInvoke).toHaveBeenCalledWith('check_for_updates');
    } finally {
      vi.useRealTimers();
    }

    const modal = await screen.findByTestId('update-modal');
    expect(within(modal).getByTestId('update-version-line')).toHaveTextContent('1.6.0');
    expect(within(modal).getByText('启动时自动检查更新。')).toBeVisible();
  });

  it('skips scheduled and menu update checks when a distribution disables updates', async () => {
    const { transport, triggerMenu } = createMockTransport();
    vi.useFakeTimers();
    try {
      render(<App client={new CoreClient(transport)} extensions={{ updatesEnabled: false }} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_UPDATE_CHECK_DELAY_MS);
        triggerMenu('app.checkForUpdates');
      });
      expect(tauriInvoke).not.toHaveBeenCalledWith('check_for_updates');
      expect(screen.queryByTestId('update-modal')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('启动自动检查已是最新时保持静默：既不弹 toast 也不弹窗', async () => {
    tauriInvoke.mockResolvedValue({ status: 'up-to-date', currentVersion: '1.5.1' });
    const { transport } = createMockTransport();
    vi.useFakeTimers();
    try {
      render(<App client={new CoreClient(transport)} />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_UPDATE_CHECK_DELAY_MS);
      });

      // 检查照常发起，但结果不打扰用户——与菜单手动检查（会 toast）区分开。
      expect(tauriInvoke).toHaveBeenCalledWith('check_for_updates');
      expect(screen.queryByText('当前已是最新版本（v1.5.1）。')).not.toBeInTheDocument();
      expect(screen.queryByTestId('update-modal')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('启动自动检查失败时保持静默：不弹错误横幅', async () => {
    tauriInvoke.mockRejectedValue('updater offline');
    const { transport } = createMockTransport();
    vi.useFakeTimers();
    try {
      render(<App client={new CoreClient(transport)} />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_UPDATE_CHECK_DELAY_MS);
      });

      expect(tauriInvoke).toHaveBeenCalledWith('check_for_updates');
      expect(screen.queryByTestId('error-banner')).not.toBeInTheDocument();
      expect(screen.queryByTestId('update-modal')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('DEB/RPM 手动下载路径：展示差异并打开下载页', async () => {
    tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'check_for_updates') {
        return {
          status: 'update-available',
          currentVersion: '1.0.3',
          version: '1.0.4',
          manualDownload: true,
          changelog: [{ version: '1.0.4', notes: '见发布页。' }],
        };
      }
      return undefined;
    });
    const { transport, triggerMenu } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    act(() => triggerMenu('app.checkForUpdates'));

    const modal = await screen.findByTestId('update-modal');
    expect(within(modal).getByTestId('install-update-btn')).toHaveTextContent('打开下载页');
    fireEvent.click(within(modal).getByTestId('install-update-btn'));
    await waitFor(() => expect(tauriInvoke).toHaveBeenCalledWith('open_releases_page'));
    await waitFor(() => expect(screen.queryByTestId('update-modal')).not.toBeInTheDocument());
  });
});

describe('App plugin HostError localization', () => {
  afterEach(() => {
    delete window.__TAURI_INTERNALS__;
  });

  it('localizes structured Tauri HostError payloads thrown during plugin install instead of showing generic app.operationFailed', async () => {
    window.__TAURI_INTERNALS__ = {};
    tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'plugins_fetch_registry') {
        return {
          registry: {
            registryVersion: '1.0',
            generatedAt: '2026-12-01T10:00:00Z',
            baseUrl: 'https://example.invalid/plugins',
            plugins: [
              {
                id: 'nova-code',
                kind: 'client',
                version: '1.0.0',
                minCoreVersion: '2.0.0',
                name: 'Nova Code',
                description: 'Nova Code 清理规则',
                platforms: ['macos'],
                hasUninstall: false,
                files: {
                  'manifest.json': { sha256: 'deadbeef', bytes: 256 },
                },
              },
            ],
          },
          fromCache: false,
        };
      }
      if (cmd === 'plugins_install_from_registry') {
        throw {
          code: 'host.plugins.checksumMismatch',
          params: { file: 'manifest.json' },
          message: 'raw fallback checksum mismatch',
        };
      }
      return undefined;
    });

    const { transport } = createMockTransport();
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(screen.getByTestId('nav-plugins'));
    fireEvent.click(await screen.findByTestId('plugins-tab-community'));
    fireEvent.click(await screen.findByTestId('registry-action-btn-nova-code'));
    fireEvent.click(await screen.findByTestId('plugin-install-confirm-btn'));

    const banner = await screen.findByTestId('error-banner');
    expect(banner).toHaveTextContent('插件文件 manifest.json SHA-256 完整性校验失败');
    expect(banner).not.toHaveTextContent('操作失败，请稍后重试。');
  });

  it('localizes structured plugins.hostUnavailable error when removing a plugin outside Tauri runtime', async () => {
    delete window.__TAURI_INTERNALS__;
    const { transport } = createMockTransport({
      plugins: [
        {
          id: 'acme-ai',
          kind: 'client',
          version: '1.0.0',
          name: 'Acme AI',
          description: 'Acme AI 清理规则',
          enabled: true,
          status: 'active',
          trustTier: 'localUnverified',
          tampered: false,
          ruleCount: 1,
          droppedRules: [],
          hasUninstall: false,
          uninstallActive: false,
          locales: {},
        },
      ],
    });
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(screen.getByTestId('nav-plugins'));
    fireEvent.click(await screen.findByTestId('plugin-remove-btn-acme-ai'));
    fireEvent.click(await screen.findByTestId('plugin-remove-confirm-btn'));

    const banner = await screen.findByTestId('error-banner');
    expect(banner).toHaveTextContent('插件市场与本地导入仅在桌面客户端环境中可用。');
    expect(banner).not.toHaveTextContent('操作失败，请稍后重试。');
  });

  it('exits scanning state cleanly when scan.cancel returns SCAN_NOT_FOUND', async () => {
    const { transport } = createMockTransport({ scanCompleteDelayMs: 60_000 });
    const baseRequest = transport.request.bind(transport);
    transport.request = (async (method, params) => {
      if (method === 'scan.cancel') {
        throw new CoreRpcError({
          code: -32002,
          message: 'Scan not found',
          data: { name: 'SCAN_NOT_FOUND' },
        });
      }
      return baseRequest(method, params);
    }) as typeof transport.request;

    render(<App client={new CoreClient(transport)} />);
    fireEvent.click(await screen.findByTestId('start-scan-button'));
    const cancelBtn = await screen.findByTestId('cancel-scan-button');
    fireEvent.click(cancelBtn);

    await waitFor(() => expect(screen.getByTestId('start-scan-button')).toBeInTheDocument());
    expect(screen.queryByTestId('error-banner')).not.toBeInTheDocument();
  });

  it('lands on SafeCleanView when safeBuckets exist, triggers selectSafeBuckets + pure-safe modal, and rolls back on cancel', async () => {
    const { transport, request } = createMockTransport({ includeSafeBuckets: true });
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(await screen.findByTestId('start-scan-button'));

    // Lands on SafeCleanView by default and hides the selection dock
    expect(await screen.findByTestId('safe-clean-view')).toBeInTheDocument();
    expect(screen.queryByTestId('selection-dock')).not.toBeInTheDocument();

    // Clicking the primary safe clean CTA calls selectSafeBuckets + trash.preview and opens pure-safe modal
    fireEvent.click(screen.getByTestId('safe-clean-primary-btn'));

    expect(await screen.findByTestId('trash-modal-toggle-details')).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith(
      'selection.apply',
      expect.objectContaining({
        op: 'selectSafeBuckets',
        scope: { kind: 'all' },
        categories: ['temporary'],
      })
    );
    expect(request).toHaveBeenCalledWith('trash.preview', expect.objectContaining({ scanId: 'scan-1' }));

    // Cancelling the modal rolls back temporary selection via clearAll
    const modal = screen.getByTestId('trash-confirm-modal');
    fireEvent.click(within(modal).getByRole('button', { name: '取消' }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        'selection.apply',
        expect.objectContaining({ op: 'clearAll' })
      );
    });
    expect(screen.queryByTestId('selection-dock')).not.toBeInTheDocument();
  });

  it('drills down from a SafeCleanView bucket to filtered ItemListView and switches back via overview mode switch', async () => {
    const { transport, request } = createMockTransport({ includeSafeBuckets: true });
    render(<App client={new CoreClient(transport)} />);

    fireEvent.click(await screen.findByTestId('start-scan-button'));
    expect(await screen.findByTestId('safe-clean-view')).toBeInTheDocument();

    // Drill down on the temporary bucket
    fireEvent.click(screen.getByTestId('safe-bucket-inspect-temporary'));

    expect(await screen.findByTestId('item-list-view')).toBeInTheDocument();
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        'items.query',
        expect.objectContaining({
          filter: expect.objectContaining({
            recommendation: 'recommended',
            category: 'temporary',
          }),
        })
      );
    });

    // Top overview mode switch lets the user return to SafeCleanView
    fireEvent.click(screen.getByTestId('safe-clean-mode-overview'));
    expect(await screen.findByTestId('safe-clean-view')).toBeInTheDocument();
  });
});
