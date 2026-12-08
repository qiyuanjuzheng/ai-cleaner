import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { BottomActionBar } from '../components/BottomActionBar';
import { FullTitleModal } from '../components/FullTitleModal';
import { RiskConfirmDialog } from '../components/RiskConfirmDialog';
import { Sidebar } from '../components/Sidebar';
import { ThemePanel } from '../components/ThemePanel';
import { Toolbar } from '../components/Toolbar';
import { TrashConfirmationModal } from '../components/TrashConfirmationModal';
import { UninstallDialog } from '../components/UninstallDialog';
import { UpdateModal } from '../components/UpdateModal';
import { bootTheme } from '../lib/bootTheme';
import { CoreClient, type CoreTransport } from '../rpc/client';
import type {
  CleanableItemDTO,
  ClientSummaryDTO,
  CoreNotification,
  LanguagePreference,
  ReportSummaryDTO,
  UninstallExecuteResponse,
  UninstallPreviewResponse,
} from '../rpc/types';
import { CleanupHistoryView } from '../views/CleanupHistoryView';
import { DevCacheView } from '../views/DevCacheView';
import { ExcludedItemsView } from '../views/ExcludedItemsView';
import { InventoryView } from '../views/InventoryView';
import { ItemListView } from '../views/ItemListView';
import { PluginsView } from '../views/PluginsView';
import { ProjectSpaceView } from '../views/ProjectSpaceView';
import { SafeCleanView } from '../views/SafeCleanView';
import { WorktreesView } from '../views/WorktreesView';
import { LocaleProvider } from './localeController';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeBuiltInCacheItem(): CleanableItemDTO {
  return {
    id: 'item-cursor-cache',
    clientId: 'cursor',
    clientName: 'Cursor',
    ruleId: 'cursor-cache',
    displayName: '缓存',
    preferredTitle: '缓存',
    fileName: 'Cache',
    path: '/Users/demo/Library/Application Support/Cursor/Cache',
    sizeBytes: 15_000_000,
    fileCount: 12,
    modifiedAt: '2026-11-29T10:00:00Z',
    category: 'cache',
    recommendation: 'recommended',
    safetyNote: 'Electron HTTP 缓存，移入废纸篓后下次启动会自动重建。',
    requiresIndividualSelection: false,
    isSessionArtifact: false,
    isDirectory: true,
    isCustom: false,
    isRecentlyModified: false,
    bulkSelectable: true,
    selected: false,
  };
}

function makeTempStructuredItem(): CleanableItemDTO {
  return {
    id: 'item-tmp-ai',
    clientId: 'other-ai-temp',
    clientName: '其他 AI 工具临时文件',
    ruleId: 'temp-ai',
    displayName: 'claude-tmp-01',
    preferredTitle: 'claude-tmp-01',
    fileName: 'claude-tmp-01',
    path: '/tmp/claude-tmp-01',
    sizeBytes: 4096,
    fileCount: 1,
    modifiedAt: '2026-11-30T08:00:00Z',
    category: 'temporary',
    recommendation: 'reviewSuggested',
    safetyNote: '近期修改（24 小时内） · 位于 /tmp，疑似仍在使用，批量勾选已跳过，确认无需保留后可手动逐条勾选。',
    safetyNoteMessage: { key: 'core.temp.aiRecentSystem', params: { hours: 24 } },
    sourceBadge: '临时文件（/tmp）',
    sourceBadgeKey: 'tmpSystem',
    requiresIndividualSelection: true,
    isSessionArtifact: false,
    isDirectory: false,
    isCustom: false,
    isRecentlyModified: true,
    bulkSelectable: false,
    selected: false,
  };
}

function makeRepoWorktreeItem(
  name: string,
  safetyKey: 'core.workspace.unmergedCommits' | 'core.workspace.dirtyAndUnmerged',
  sourceBadgeKey?: 'repoWorktree',
): CleanableItemDTO {
  return {
    ...makeBuiltInCacheItem(),
    id: `item-worktree-${name}`,
    clientId: 'claude-code',
    clientName: 'Claude Code',
    ruleId: 'claude-code-repo-worktrees',
    displayName: `sample-repo / ${name}`,
    preferredTitle: `sample-repo / ${name}`,
    fileName: name,
    path: `/Users/demo/sample-repo/.claude/worktrees/${name}`,
    sizeBytes: 2048,
    category: 'sessions',
    recommendation: 'reviewSuggested',
    safetyNote: '工作树包含需要检查的本地提交。',
    safetyNoteMessage: { key: safetyKey },
    sourceBadge: '仓库内 Worktree',
    sourceBadgeKey,
    requiresIndividualSelection: true,
    bulkSelectable: false,
  };
}

function makeClientSummary(): ClientSummaryDTO {
  return {
    id: 'cursor',
    name: 'Cursor',
    symbolName: 'terminal',
    accentToken: 'cursor',
    kind: 'builtInClient',
    itemCount: 1,
    totalSizeBytes: 15_000_000,
    recommendedSizeBytes: 15_000_000,
    reviewSuggestedSizeBytes: 0,
    protectedSizeBytes: 0,
    install: {
      installed: true,
      running: false,
    },
  };
}

function makeReportSummary(overrides: Partial<ReportSummaryDTO> = {}): ReportSummaryDTO {
  return {
    scannedAt: '2026-11-30T08:00:02Z',
    totalBuiltInProfilesCount: 40,
    detectedBuiltInClientsCount: 1,
    skippedProtectedCount: 2,
    totalSizeBytes: 15_004_096,
    recommendedSizeBytes: 15_000_000,
    reviewSuggestedSizeBytes: 4096,
    protectedSizeBytes: 0,
    totalDiskFootprintBytes: 15_004_096,
    totalItemCount: 2,
    totalRecommendedCount: 1,
    totalReviewSuggestedCount: 1,
    totalProtectedItemCount: 0,
    ...overrides,
  };
}

describe('English views and modals', () => {
  it('renders core views and modals in English with zero residual CJK characters', async ({ onTestFinished }) => {
    // Give the real virtual list a measurable viewport in jsdom.
    const viewportHeight = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('virtual-list-viewport') ? 500 : 0;
    });
    onTestFinished(() => { viewportHeight.mockRestore(); });

    const item = makeBuiltInCacheItem();
    const tempItem = makeTempStructuredItem();
    const unmergedWorktree = makeRepoWorktreeItem(
      'unmerged', 'core.workspace.unmergedCommits', 'repoWorktree',
    );
    const dirtyWorktree = makeRepoWorktreeItem('dirty-unmerged', 'core.workspace.dirtyAndUnmerged');
    const client = makeClientSummary();
    const summary = makeReportSummary({
      totalSizeBytes: 15_008_192,
      reviewSuggestedSizeBytes: 8192,
      totalDiskFootprintBytes: 15_008_192,
      totalItemCount: 4,
      totalReviewSuggestedCount: 3,
    });

    const uninstallPreview: UninstallPreviewResponse = {
      confirmationToken: 'tok-1',
      plan: {
        clientId: 'cursor',
        clientName: 'Cursor',
        includeUserData: false,
        includeCredentials: false,
        totalBytes: 120_000_000,
        isExecutable: true,
        blockers: [
          {
            kind: 'running',
            process: 'Cursor',
            message: '客户端仍在运行（Cursor），请先退出后再卸载',
          },
        ],
        warnings: ['通过包管理器卸载的软件不会进入废纸篓，需要时可重新安装'],
        warningMessages: [{ key: 'core.uninstall.warn.packageNoTrash' }],
        skipped: [],
        entries: [
          {
            id: 'cursor-app-support',
            displayName: 'Cursor 应用数据',
            tier: 'app',
            kind: 'appBundle',
            path: '/Applications/Cursor.app',
            commandLine: null,
            sizeBytes: 120_000_000,
            fileCount: 100,
            isDirectory: true,
            isPackage: false,
          },
        ],
      },
    };

    const { container } = render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <div>
          <Toolbar
            themeChoice="system"
            themeLabel="Follow System"
            onSelectTheme={vi.fn()}
            refreshAction={{
              label: 'Rescan',
              title: 'Rescan (⌘R)',
              isRefreshing: false,
              disabled: false,
              onRefresh: vi.fn(),
            }}
          />

          <Sidebar
            selection={{ kind: 'allClients' }}
            onSelect={vi.fn()}
            isScanning={false}
            reportSummary={summary}
            clients={[client]}
            historicalFreedBytes={25_000_000}
            excludedCount={1}
            diskCapacity={{ total: 500_000_000_000, available: 200_000_000_000 }}
            diskUnavailable={false}
            lastScanTime="2026-11-30T08:00:02Z"
            platform="macos"
            effectiveTheme="light"
          />

          <ItemListView
            visible
            selection={{ kind: 'allClients' }}
            reportSummary={summary}
            activeClient={null}
            scopeStats={{
              recommendedBytes: 15_000_000,
              recommendedCount: 1,
              reviewBytes: 8192,
              reviewCount: 3,
              protectedBytes: 0,
              protectedCount: 0,
            }}
            isScanning={false}
            isCleaning={false}
            scanProgress={null}
            excludedCount={1}
            filter={{}}
            searchInput=""
            sortOrder="sizeDesc"
            groupsSessionsByProject
            groups={[
              {
                recommendation: 'recommended',
                itemCount: 1,
                totalBytes: 15_000_000,
                allBulkSelected: false,
              },
              {
                recommendation: 'reviewSuggested',
                itemCount: 3,
                totalBytes: 8192,
                allBulkSelected: false,
              },
            ]}
            total={4}
            pageItems={new Map([[0, { items: [item, tempItem, unmergedWorktree, dirtyWorktree], selectionRevision: 0 }]])}
            selectionRevision={0}
            platform="macos"
            effectiveTheme="light"
            viewportKey="all"
            onStartScan={vi.fn()}
            onCancelScan={vi.fn()}
            onOpenExcluded={vi.fn()}
            onOpenClientProjects={vi.fn()}
            onRequestUninstall={vi.fn()}
            onSelectRecommendedInScope={vi.fn()}
            onSelectAllVisible={vi.fn()}
            onInvertVisible={vi.fn()}
            onChangeFilter={vi.fn()}
            onChangeSearchInput={vi.fn()}
            onChangeSortOrder={vi.fn()}
            onChangeGroupsSessionsByProject={vi.fn()}
            onResetFilters={vi.fn()}
            onRequestPage={vi.fn()}
            onToggleItem={vi.fn()}
            onToggleSection={vi.fn()}
            onToggleProjectGroup={vi.fn()}
            onExcludeItem={vi.fn()}
            onRevealItem={vi.fn()}
            onCopyPath={vi.fn()}
            onInspectFullTitle={vi.fn()}
          />

          <CleanupHistoryView
            visible
            records={[
              {
                id: 'hist-1',
                timestamp: '2026-11-30T08:00:00Z',
                freedBytes: 15_000_000,
                trashedCount: 1,
                clientBreakdown: [
                  {
                    clientID: 'other-ai-temp',
                    clientName: '其他 AI 工具临时文件',
                    freedBytes: 15_000_000,
                    itemCount: 1,
                  },
                  {
                    clientID: 'inventory',
                    clientName: '技能与 MCP',
                    freedBytes: 4096,
                    itemCount: 1,
                  },
                ],
                categoryBreakdown: [
                  {
                    category: 'cache',
                    freedBytes: 15_000_000,
                    itemCount: 1,
                  },
                ],
                sampleItemNames: ['Cache'],
              },
            ]}
            platform="macos"
            effectiveTheme="light"
            onDeleteRecord={vi.fn().mockResolvedValue(undefined)}
            onClearAll={vi.fn().mockResolvedValue(undefined)}
          />

          <ExcludedItemsView
            visible
            records={[
              {
                id: 'ex-1',
                normalizedPath: '/tmp/claude-tmp-01',
                displayName: 'claude-tmp-01',
                clientID: 'other-ai-temp',
                clientName: '其他 AI 工具临时文件',
                category: 'temporary',
                isDirectory: false,
                excludedAt: '2026-11-30T08:00:00Z',
              },
            ]}
            statuses={{ 'ex-1': false }}
            platform="macos"
            effectiveTheme="light"
            onRestore={vi.fn().mockResolvedValue(undefined)}
            onRestoreAll={vi.fn().mockResolvedValue(undefined)}
            onReveal={vi.fn()}
            onCopyPath={vi.fn()}
          />

          <ProjectSpaceView
            visible
            initialClientId="codex"
            clientDisplayNames={{ codex: 'Codex' }}
            core={
              new CoreClient({
                request: vi.fn(async (method: string) => {
                  if (method === 'projectSpace.list') {
                    return {
                      projects: [
                        {
                          projectId: 'git:/Users/demo/sample-repo/.git',
                          name: 'sample-repo',
                          workspacePath: '/Users/demo/sample-repo',
                          identifiedBytes: 15_002_048,
                          recommendedBytes: 15_000_000,
                          protection: 'partial',
                          isProjectProtected: false,
                        },
                        {
                          projectId: 'unidentified',
                          name: '未识别项目',
                          identifiedBytes: 4096,
                          recommendedBytes: 0,
                          protection: 'none',
                          isProjectProtected: false,
                        },
                      ],
                    };
                  }
                  if (method === 'items.query') {
                    return {
                      reportRevision: 1,
                      total: 2,
                      groups: [],
                      items: [
                        { ...item, projectSpaceKind: 'session' },
                        { ...unmergedWorktree, isWorktree: true, projectSpaceKind: 'worktree' },
                      ],
                    };
                  }
                  return {};
                }) as CoreTransport['request'],
                onNotification: () => () => {},
                onMenuAction: () => () => {},
                revealScanItem: vi.fn(async () => {}),
    revealWorkspacePath: vi.fn(async () => {}),
                revealExcludedItem: vi.fn(async () => {}),
                revealInventoryItem: vi.fn(async () => {}),
                pickDirectory: vi.fn(async () => null),
                getHostPlatform: vi.fn(async () => 'macos' as const),
                setWindowScheme: vi.fn(async () => {}),
              })
            }
            scanId="scan-en"
            reportRevision={1}
            selectionRevision={1}
            isScanning={false}
            isCleaning={false}
            platform="macos"
            onOpenAllWorktrees={vi.fn()}
            onStartScan={vi.fn()}
            onToggleItem={vi.fn().mockResolvedValue(undefined)}
            onToggleProtection={vi.fn().mockResolvedValue(undefined)}
            onInspectFullTitle={vi.fn()}
            onRevealItem={vi.fn()}
            onScanNotFound={vi.fn()}
          />

          <TrashConfirmationModal
            preview={{
              confirmationToken: 't-1',
              items: [item],
              totalBytes: 15_000_000,
              hasNotRecommended: false,
            }}
            platform="macos"
            isExecuting={false}
            staleError={null}
            onCancel={vi.fn()}
            onConfirm={vi.fn()}
            onRefreshPreview={vi.fn()}
          />

          <RiskConfirmDialog item={item} platform="macos" onCancel={vi.fn()} onConfirm={vi.fn()} />
          <FullTitleModal item={tempItem} platform="macos" onCopyText={vi.fn()} onReveal={vi.fn()} onClose={vi.fn()} />
          <UninstallDialog
            client={client}
            platform="macos"
            onPreview={vi.fn().mockResolvedValue(uninstallPreview)}
            onExecute={vi.fn().mockResolvedValue({} as UninstallExecuteResponse)}
            onCopyText={vi.fn()}
            onClose={vi.fn()}
          />
          <UpdateModal
            info={{
              status: 'update-available',
              currentVersion: '2.0.0',
              version: '2.1.0',
              manualDownload: false,
              changelog: [{ version: '2.1.0', notes: 'Bug fixes' }],
            }}
            isInstalling={false}
            onInstall={vi.fn()}
            onClose={vi.fn()}
          />
          <ThemePanel
            open
            selectedChoice="system"
            onSelect={vi.fn()}
            onClose={vi.fn()}
          />
          <BottomActionBar
            visible
            selection={{
              selectionRevision: 1,
              selectedCount: 1,
              selectedBytes: 15_000_000,
              hasNotRecommended: false,
            }}
            isScanning={false}
            isCleaning={false}
            lastCleanupResult={null}
            celebrationKey={0}
            platform="macos"
            onClearSelection={vi.fn()}
            onRequestTrash={vi.fn()}
            onDismissResult={vi.fn()}
            onOpenHistory={vi.fn()}
          />
        </div>
      </LocaleProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Uninstall Cursor')).toBeInTheDocument();
      expect(screen.getByText(/still running \(Cursor\)/i)).toBeInTheDocument();
    });

    // Core English UI copy present
    expect(screen.getByTestId('dashboard-title')).toHaveTextContent('Overview');
    expect(screen.getByTestId('nav-dev-cache')).toHaveTextContent('Dev Caches');
    expect(screen.getAllByText('Cleanup History').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Excluded').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Move to Trash').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Other AI Tool Temp Files').length).toBeGreaterThan(0);
    expect(screen.getByTitle(/Modified recently \(within 24h\)/i)).toBeInTheDocument();
    expect(screen.getByText('Cursor App Data')).toBeInTheDocument();
    expect(screen.getAllByText('Repo Worktree')).toHaveLength(2);
    expect(screen.getByTitle(
      /contains commits unreachable from any other local branch or local remote-tracking ref/i,
    )).toBeInTheDocument();
    expect(screen.getByTitle(
      /has uncommitted changes and commits unreachable from any other local branch or local remote-tracking ref/i,
    )).toBeInTheDocument();

    // Zero leftover CJK characters anywhere in the English DOM
    const visibleText = container.textContent ?? '';
    expect(visibleText).not.toMatch(CJK_RE);
  });

  it('renders PluginsView in English across Installed, Community Registry, and modals with zero CJK characters', async () => {
    const { container } = render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <PluginsView
          visible
          effectiveTheme="light"
          hostPlatform="macos"
          plugins={[
            {
              id: 'acme-ai',
              kind: 'client',
              version: '1.0.0',
              name: 'Acme AI',
              author: 'Acme Labs',
              description: '中文描述回退测试',
              enabled: true,
              status: 'active',
              trustTier: 'officialRegistry',
              tampered: false,
              ruleCount: 2,
              droppedRules: [],
              hasUninstall: true,
              uninstallActive: true,
              locales: {
                en: {
                  name: 'Acme AI',
                  description: 'Clean Acme AI caches and chat logs',
                  rules: {},
                  installEntries: {},
                },
              },
            },
            {
              id: 'tampered-ext',
              kind: 'extension',
              extendsClientId: 'cursor',
              version: '0.5.0',
              name: '中文扩展名',
              author: 'Tester',
              description: '中文扩展描述',
              enabled: false,
              status: 'error',
              trustTier: 'localUnverified',
              tampered: true,
              ruleCount: 0,
              droppedRules: [
                {
                  ruleId: 'bad-rule',
                  path: '~/Secrets',
                  reason: '规则路径不合法或不适用于当前平台：~/Secrets',
                  reasonMessage: {
                    key: 'plugin.rule.dropped.invalidPath',
                    params: { path: '~/Secrets' },
                  },
                },
              ],
              hasUninstall: true,
              uninstallActive: false,
              locales: {
                en: {
                  name: 'Tampered Extension',
                  description: 'Extra cleanup paths for Cursor',
                  rules: {},
                  installEntries: {},
                },
              },
              errorReason: 'manifest.json 格式或字段无效',
              errorMessage: { key: 'plugin.error.invalidManifest' },
            },
          ]}
          builtInClients={[
            {
              id: 'codex',
              name: 'Codex',
              symbolName: 'cpu',
              accentToken: 'codex',
              description: '中文描述回退测试',
              protectedSummary: '中文保护范围回退测试',
              enabled: true,
              ruleCount: 1,
              hasUninstall: true,
              tempSignatures: ['codex-*', 'com.openai.codex'],
              rules: [
                {
                  id: 'codex-cli-cache',
                  displayName: '中文规则名回退测试',
                  category: 'cache',
                  path: '~/.codex/cache',
                  recommendation: 'recommended',
                },
              ],
            },
          ]}
          loadingPlugins={false}
          registryResponse={{
            registry: {
              registryVersion: '1.0',
              generatedAt: '2026-12-01T10:00:00Z',
              baseUrl: 'https://example.invalid/plugins',
              plugins: [
                {
                  id: 'acme-ai',
                  kind: 'client',
                  version: '1.2.0',
                  minCoreVersion: '2.0.0',
                  name: 'Acme AI',
                  author: 'Acme Labs',
                  description: '中文市场描述',
                  descriptionEn: 'Clean Acme AI caches and chat logs',
                  platforms: ['macos', 'linux'],
                  hasUninstall: true,
                  files: {
                    'manifest.json': {
                      sha256: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000',
                      bytes: 1024,
                    },
                  },
                },
                {
                  id: 'nova-code',
                  kind: 'client',
                  version: '2.0.0',
                  minCoreVersion: '2.0.0',
                  name: 'Nova Code',
                  author: 'Nova Studio',
                  description: '中文市场描述2',
                  descriptionEn: 'Clean Nova Code caches and logs',
                  platforms: ['windows'],
                  hasUninstall: true,
                  files: {
                    'manifest.json': {
                      sha256: 'bbbb1111cccc2222dddd3333eeee4444ffff5555aaaa66667777888899990000',
                      bytes: 1200,
                    },
                  },
                },
              ],
            },
            fromCache: true,
            cachedAt: '2026-12-01T09:00:00Z',
          }}
          loadingRegistry={false}
          registryError={null}
          busyPluginId={null}
          onToggleEnabled={vi.fn().mockResolvedValue(undefined)}
          onReloadPlugins={vi.fn().mockResolvedValue(undefined)}
          onRefreshRegistry={vi.fn().mockResolvedValue(undefined)}
          onInstallFromRegistry={vi.fn().mockResolvedValue(undefined)}
          onImportLocal={vi.fn().mockResolvedValue(undefined)}
          onRemovePlugin={vi.fn().mockResolvedValue(undefined)}
          onRequestRescan={vi.fn()}
        />
      </LocaleProvider>
    );

    // Expand details on Installed tab and assert zero CJK
    fireEvent.click(screen.getByTestId('plugin-details-btn-tampered-ext'));
    expect(screen.getByText('Client Plugins')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-details-panel-tampered-ext')).toHaveTextContent(
      'manifest.json is malformed or contains invalid fields'
    );
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    // Switch to Built-in tab, expand details, and assert zero CJK
    fireEvent.click(screen.getByTestId('plugins-tab-builtin'));
    expect(screen.getByTestId('builtin-card-codex')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('builtin-details-btn-codex'));
    expect(screen.getByTestId('builtin-details-panel-codex')).toHaveTextContent('Codex CLI Cache');
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    // Switch to Community Registry tab and open Install modal, assert zero CJK
    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    expect(screen.getByTestId('plugins-offline-banner')).toHaveTextContent('Unable to reach the plugin registry');
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    fireEvent.click(screen.getByTestId('registry-action-btn-nova-code'));
    await screen.findByTestId('plugin-install-modal');
    expect(container.textContent ?? '').not.toMatch(CJK_RE);
  });

  it('renders InventoryView in English across Skills, duplicate breakdown, rejected sources, cleanup bar/modal, and MCP tab with zero CJK characters', async () => {
    const onPreviewCleanup = vi.fn().mockResolvedValue({
      token: 'tok-en-1',
      revision: 1,
      plan: {
        groups: [
          {
            groupId: 'grp-1',
            name: 'deploy-helper',
            keptEntryId: 'ent-1',
            keptPath: '/Users/demo/.agents/skills/deploy-helper',
          },
        ],
        removals: [
          {
            entryId: 'ent-2',
            groupId: 'grp-1',
            path: '/Users/demo/.codex/skills/deploy-helper',
            kind: 'duplicateCopy',
            bytes: 24_000,
          },
        ],
        skipped: [
          {
            entryId: 'ent-skip-1',
            path: '/Users/demo/.trae/skills/x',
            reason: '被安全策略拦截',
            reasonMessage: {
              key: 'inventory.cleanup.softProtectedChild',
              params: { name: 'memory.md', reason: 'protected' },
            },
          },
        ],
      },
      totalBytes: 24_000,
    });
    const onExecuteCleanup = vi.fn().mockResolvedValue({
      result: {
        trashedItems: [],
        skippedProtectedItems: [],
        failedItems: [],
        trashedCount: 1,
        freedBytes: 24_000,
        completedAt: '',
      },
    });

    const { container } = render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <InventoryView
          visible
          loading={false}
          platform="macos"
          effectiveTheme="light"
          onRefresh={vi.fn()}
          onReveal={vi.fn()}
          onCopyPath={vi.fn()}
          onPreviewCleanup={onPreviewCleanup}
          onExecuteCleanup={onExecuteCleanup}
          data={{
            revision: 1,
            generatedAt: '2026-12-04T12:00:00Z',
            sources: [
              {
                sourceId: 'src-agents',
                clientId: 'agents',
                kind: 'skillsRoot',
                path: '/Users/demo/.agents/skills',
                trust: 'builtIn',
                allowsCleanup: true,
                status: 'ok',
              },
            ],
            rejectedSources: [
              {
                clientId: 'custom-plugin',
                kind: 'skillsRoot',
                rawPath: '~/Secrets/skills',
                reason: '盘点路径位于受保护目录：~/Secrets/skills',
                reasonMessage: {
                  key: 'inventory.source.rejected.unsafeLocation',
                  params: { path: '~/Secrets/skills' },
                },
              },
            ],
            skillEntities: [
              {
                entryId: 'ent-1',
                sourceId: 'src-agents',
                clientId: 'agents',
                entityKey: { volumeId: 1, fileId: 1, fileIdHigh: 0 },
                name: 'deploy-helper',
                description: 'Deploy helper skill',
                version: '1.0.0',
                path: '/Users/demo/.agents/skills/deploy-helper',
                sizeBytes: 32_000,
                reclaimableBytes: 0,
                sharedBytes: 0,
                fileCount: 3,
                modifiedAt: '2026-12-01T10:00:00Z',
                contentHash: 'hash-1',
                trust: 'builtIn',
                allowsCleanup: true,
                managedByLock: false,
                mounts: [
                  {
                    entryId: 'mnt-1',
                    sourceId: 'src-cursor',
                    clientId: 'cursor',
                    name: 'deploy-helper',
                    path: '/Users/demo/.cursor/skills/deploy-helper',
                    targetPath: '/Users/demo/.agents/skills/deploy-helper',
                    trust: 'builtIn',
                    allowsCleanup: true,
                    removable: true,
                  },
                ],
                dependentMountCount: 1,
                depsMissing: ['node'],
                depsUnknown: [],
                removable: false,
              },
              {
                entryId: 'ent-2',
                sourceId: 'src-codex',
                clientId: 'codex',
                entityKey: { volumeId: 1, fileId: 2, fileIdHigh: 0 },
                name: 'deploy-helper',
                description: 'Deploy helper skill',
                path: '/Users/demo/.codex/skills/deploy-helper',
                sizeBytes: 32_000,
                reclaimableBytes: 24_000,
                sharedBytes: 8_000,
                fileCount: 3,
                modifiedAt: '2026-12-02T10:00:00Z',
                contentHash: 'hash-1',
                trust: 'localUnverified',
                allowsCleanup: false,
                managedByLock: true,
                mounts: [],
                dependentMountCount: 0,
                depsMissing: [],
                depsUnknown: [],
                removable: true,
              },
            ],
            unlinkedMounts: [
              {
                entryId: 'unlinked-1',
                sourceId: 'src-cursor',
                clientId: 'cursor',
                name: 'broken-skill',
                path: '/Users/demo/.cursor/skills/broken-skill',
                targetPath: '/Users/demo/.agents/skills/missing',
                kind: 'dangling',
                trust: 'builtIn',
                allowsCleanup: true,
                removable: true,
              },
            ],
            groups: [
              {
                groupId: 'grp-1',
                name: 'deploy-helper',
                kind: 'duplicateCopies',
                entityIds: ['ent-1', 'ent-2'],
                keptEntityId: 'ent-1',
                removableEntityIds: ['ent-2'],
                switchedForDependents: true,
                reclaimableBytes: 24_000,
              },
            ],
            mcpServers: [
              {
                entryId: 'mcp-en-1',
                sourceId: 'src-claude-mcp',
                clientId: 'claude-code',
                name: 'chrome-devtools',
                transport: 'stdio',
                command: 'npx',
                args: ['chrome-devtools-mcp@latest', '--token=<redacted>'],
                envKeys: ['API_TOKEN'],
                headerKeys: [],
                scope: 'user',
                configPath: '/Users/demo/.claude.json',
                status: 'warn',
                statusReason: 'packageNotCached',
                statusReasonMessage: { key: 'inventory.reason.packageNotCached' },
                commandOutsidePath: false,
              },
              {
                entryId: 'mcp-en-2',
                sourceId: 'src-cursor-mcp',
                clientId: 'cursor',
                name: 'missing-bin',
                transport: 'stdio',
                command: 'definitely-missing-bin',
                args: [],
                envKeys: [],
                headerKeys: [],
                scope: 'project',
                projectPath: '/Users/demo/workspace',
                configPath: '/Users/demo/workspace/.mcp.json',
                status: 'broken',
                statusReason: 'commandNotFound',
                statusReasonMessage: { key: 'inventory.reason.commandNotFound' },
                commandOutsidePath: true,
              },
            ],
          }}
        />
      </LocaleProvider>,
    );

    fireEvent.click(screen.getByTestId('inventory-rejected-toggle'));
    fireEvent.click(screen.getByTestId('inventory-row-ent-2'));
    expect(screen.getByTestId('inventory-detail-panel')).toHaveTextContent('Shared Skills Library');
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    fireEvent.click(screen.getByTestId('inventory-row-unlinked-1'));
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    // Cleanup bar and confirmation modal in English with zero CJK
    expect(screen.getByTestId('inventory-cleanup-bar')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('inventory-check-ent-2'));
    fireEvent.click(screen.getByTestId('inventory-cleanup-submit'));
    await screen.findByTestId('inventory-cleanup-modal');
    expect(container.textContent ?? '').not.toMatch(CJK_RE);
    fireEvent.click(screen.getByTestId('inventory-cleanup-cancel'));
    expect(screen.queryByTestId('inventory-cleanup-modal')).toBeNull();

    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    expect(screen.getByTestId('inventory-mcp-row-mcp-en-1')).toHaveTextContent('Warning');
    expect(screen.getByTestId('inventory-mcp-row-mcp-en-2')).toHaveTextContent('Possibly Broken');
    fireEvent.click(screen.getByTestId('inventory-mcp-row-mcp-en-1'));
    expect(screen.getByTestId('inventory-mcp-detail')).toHaveTextContent('chrome-devtools');
    expect(container.textContent ?? '').not.toMatch(CJK_RE);
  });

  it('renders DevCacheView in English across global caches, Cargo target, runningBlocked, preview modal, and result banner with zero CJK characters', async () => {
    const uvItem = {
      id: 'devcache:uv:cache',
      toolID: 'uv' as const,
      toolName: 'uv',
      ecosystem: 'python' as const,
      scope: 'globalCache' as const,
      cachePath: '/Users/demo/Library/Caches/uv',
      sizeBytes: 1_500_000_000,
      sizeIsEstimate: true,
      actionKind: 'cliPrune' as const,
      commandPreview: 'uv cache prune',
      status: 'ready' as const,
    };
    const npmItem = {
      id: 'devcache:npm:_cacache',
      toolID: 'npm' as const,
      toolName: 'npm',
      subLabelKey: '_cacache',
      ecosystem: 'javascript' as const,
      scope: 'globalCache' as const,
      cachePath: '/Users/demo/.npm/_cacache',
      sizeBytes: 600_000_000,
      sizeIsEstimate: false,
      actionKind: 'trashDirectory' as const,
      status: 'ready' as const,
    };
    const runningItem = {
      id: 'devcache:pnpm:store',
      toolID: 'pnpm' as const,
      toolName: 'pnpm',
      ecosystem: 'javascript' as const,
      scope: 'globalCache' as const,
      cachePath: '/Users/demo/Library/pnpm/store',
      sizeBytes: 400_000_000,
      sizeIsEstimate: true,
      actionKind: 'cliPrune' as const,
      commandPreview: 'pnpm store prune',
      status: 'runningBlocked' as const,
      statusReason: 'processRunning',
      statusMessage: { key: 'devCache.reason.processRunning' },
    };
    const cargoTargetItem = {
      id: 'devcache:cargo-target:demo',
      toolID: 'cargoTarget' as const,
      toolName: 'Cargo',
      projectName: 'sample-crate',
      ecosystem: 'rust' as const,
      scope: 'projectBuild' as const,
      cachePath: '/Users/demo/workspace/sample-crate/target',
      sizeBytes: 900_000_000,
      sizeIsEstimate: false,
      actionKind: 'trashDirectory' as const,
      status: 'ready' as const,
    };

    const snapshot = {
      snapshotID: 'snap-en-1',
      scannedAt: '2026-12-07T08:00:00Z',
      items: [uvItem, npmItem, runningItem, cargoTargetItem],
      totalBytes: 3_400_000_000,
      readyTrashBytes: 1_500_000_000,
      readyPruneTotalBytes: 1_500_000_000,
      configuredRepoRootCount: 1,
    };

    const onPreview = vi.fn().mockResolvedValue({
      snapshotID: 'snap-en-1',
      executableItems: [
        { ...uvItem, blocked: false },
        { ...cargoTargetItem, blocked: false },
      ],
      blockedItems: [
        {
          ...runningItem,
          blocked: true,
          statusReason: 'processRunning',
          statusMessage: { key: 'devCache.reason.processRunning' },
        },
      ],
      trashBytes: 900_000_000,
      pruneTotalBytes: 1_500_000_000,
    });

    const onExecute = vi.fn().mockResolvedValue({
      snapshotID: 'snap-en-1',
      results: [
        {
          id: uvItem.id,
          toolID: 'uv' as const,
          toolName: 'uv',
          actionKind: 'cliPrune' as const,
          status: 'succeeded' as const,
          beforeBytes: 1_500_000_000,
          afterBytes: 1_000_000_000,
          freedBytes: 500_000_000,
        },
        {
          id: cargoTargetItem.id,
          toolID: 'cargoTarget' as const,
          toolName: 'Cargo',
          projectName: 'sample-crate',
          actionKind: 'trashDirectory' as const,
          status: 'succeeded' as const,
          beforeBytes: 900_000_000,
          afterBytes: 0,
          freedBytes: 900_000_000,
        },
      ],
      totalFreedBytes: 1_400_000_000,
      succeededCount: 2,
      blockedCount: 0,
      failedCount: 0,
      snapshot,
    });

    const onNotify = vi.fn();
    const { container } = render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <DevCacheView
          snapshot={snapshot}
          loading={false}
          error={null}
          platform="macos"
          onRescan={vi.fn()}
          onPreview={onPreview}
          onExecute={onExecute}
          onRevealPath={vi.fn()}
          onAddRepoRoot={vi.fn()}
          onNotify={onNotify}
        />
      </LocaleProvider>,
    );

    expect(screen.getByTestId('devcache-view')).toHaveTextContent('Dev Caches');
    expect(screen.getByTestId('devcache-global-section')).toHaveTextContent('Global Tool Caches');
    expect(screen.getByTestId('devcache-project-section')).toHaveTextContent('sample-crate');
    expect(screen.getByTestId(`devcache-reason-${runningItem.id}`)).toHaveTextContent(
      'Tool is currently running; cleanup blocked',
    );
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    // Select all ready items and open preview modal
    fireEvent.click(screen.getByTestId('devcache-select-all'));
    fireEvent.click(screen.getByTestId('devcache-clean-selected'));

    await screen.findByTestId('devcache-preview-modal');
    expect(screen.getByTestId('devcache-preview-prune-section')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-preview-trash-section')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-preview-blocked-section')).toBeInTheDocument();
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    // Execute and verify toast notification has zero CJK and no inline result banner is inserted
    fireEvent.click(screen.getByTestId('devcache-preview-confirm'));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('devcache-result-banner')).not.toBeInTheDocument();
    expect(onNotify.mock.calls[0]?.[0] as string).not.toMatch(CJK_RE);
    expect(container.textContent ?? '').not.toMatch(CJK_RE);
  });
});

describe('Live language switching in App', () => {
  it('switches zh-CN to en instantaneously without triggering a rescan and forwards localized search hints', async () => {
    let savedLanguage: LanguagePreference = 'zh-CN';
    let notificationListener: ((n: CoreNotification) => void) | null = null;
    let scanStartCalls = 0;
    const setAppLocaleCalls: string[] = [];
    const itemsQueryFilters: Array<Record<string, unknown>> = [];

    const cacheItem = makeBuiltInCacheItem();
    const client = makeClientSummary();
    const summary = makeReportSummary();

    const transport: CoreTransport = {
      async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        const p = (params ?? {}) as Record<string, unknown>;
        switch (method) {
          case 'core.handshake':
            return {
              protocolVersion: '1.0',
              coreVersion: '2.0.0',
              platform: 'macos',
              capabilities: ['scan', 'items', 'selection', 'trash', 'history', 'excluded', 'projects', 'settings', 'uninstall'],
            } as T;
          case 'settings.get':
            return {
              themeId: 'default',
              appearanceMode: 'light',
              seasonalPromptYear: null,
              language: savedLanguage,
            } as T;
          case 'settings.set':
            if (typeof p.language === 'string') {
              savedLanguage = p.language as LanguagePreference;
            }
            return {
              themeId: 'default',
              appearanceMode: 'light',
              seasonalPromptYear: null,
              language: savedLanguage,
            } as T;
          case 'disk.capacity':
            return { total: 500_000_000_000, available: 200_000_000_000 } as T;
          case 'history.list':
            return { records: [] } as T;
          case 'excluded.list':
            return { records: [], statuses: {} } as T;
          case 'report.summary':
            return summary as T;
          case 'clients.list':
            return { clients: [client] } as T;
          case 'scan.start': {
            scanStartCalls += 1;
            const scanId = `scan-${scanStartCalls}`;
            setTimeout(() => {
              notificationListener?.({
                jsonrpc: '2.0',
                method: 'scan.completed',
                params: {
                  scanId,
                  status: 'completed',
                  reportRevision: 1,
                  summary,
                },
              });
            }, 0);
            return { scanId } as T;
          }
          case 'items.query': {
            if (p.filter && typeof p.filter === 'object') {
              itemsQueryFilters.push(p.filter as Record<string, unknown>);
            }
            return {
              total: 1,
              offset: 0,
              limit: 200,
              items: [cacheItem],
              groups: [
                {
                  recommendation: 'recommended',
                  itemCount: 1,
                  totalBytes: cacheItem.sizeBytes,
                  allBulkSelected: false,
                  startIndex: 0,
                },
              ],
              scopeStats: {
                recommendedBytes: cacheItem.sizeBytes,
                recommendedCount: 1,
                reviewBytes: 0,
                reviewCount: 0,
                protectedBytes: 0,
                protectedCount: 0,
              },
              selection: {
                selectedCount: 0,
                selectedBytes: 0,
                selectedNotRecommendedCount: 0,
                selectedNotRecommendedBytes: 0,
              },
            } as T;
          }
          default:
            return {} as T;
        }
      },
      onNotification(listener) {
        notificationListener = listener;
        return () => {
          notificationListener = null;
        };
      },
      onMenuAction() {
        return () => {};
      },
      async revealScanItem() {},
      async revealExcludedItem() {},
      async revealWorkspacePath() {},
      async revealInventoryItem() {},
      async pickDirectory() {
        return null;
      },
      async getHostPlatform() {
        return 'macos';
      },
      async setAppLocale(locale) {
        setAppLocaleCalls.push(locale);
      },
    };

    const clientRpc = new CoreClient(transport);
    const boot = await bootTheme(clientRpc);

    render(<App client={clientRpc} boot={boot} />);

    // Start initial scan in zh-CN
    const startBtn = await screen.findByRole('button', { name: /开始扫描/ });
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(screen.getByTestId('dashboard-title')).toHaveTextContent('空间总览');
    });
    expect(scanStartCalls).toBe(1);

    // Switch language via toolbar dropdown to English
    fireEvent.click(screen.getByTestId('toolbar-language'));
    fireEvent.click(screen.getByTestId('language-option-en'));

    await waitFor(() => {
      expect(screen.getByTestId('dashboard-title')).toHaveTextContent('Overview');
    });
    expect(document.documentElement.lang).toBe('en');
    expect(savedLanguage).toBe('en');
    expect(setAppLocaleCalls).toContain('en');
    // Must NOT trigger a rescan
    expect(scanStartCalls).toBe(1);

    // Typing an English search keyword forwards localized search hints to items.query
    const searchInput = screen.getByTestId('items-search-input');
    fireEvent.change(searchInput, { target: { value: 'Cache' } });

    await waitFor(() => {
      const hasHint = itemsQueryFilters.some(
        (f) => Array.isArray(f.matchingCategories) && f.matchingCategories.includes('cache')
      );
      expect(hasHint).toBe(true);
    });

    // The sidecar recognizes the localized source badge as an item search term.
    fireEvent.change(searchInput, { target: { value: 'Repo Worktree' } });
    await waitFor(() => {
      expect(itemsQueryFilters).toContainEqual(expect.objectContaining({ search: 'Repo Worktree' }));
    });

    // Switch back to zh-CN without rescanning
    fireEvent.click(screen.getByTestId('toolbar-language'));
    fireEvent.click(screen.getByTestId('language-option-zh-CN'));

    await waitFor(() => {
      expect(screen.getByTestId('dashboard-title')).toHaveTextContent('空间总览');
    });
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(scanStartCalls).toBe(1);
  });

  it('renders WorktreesView and its Scan Folders popover in English with zero residual CJK', async () => {
    const wtItem = makeRepoWorktreeItem('feat-bilingual', 'core.workspace.dirtyAndUnmerged', 'repoWorktree');
    const transport: CoreTransport = {
      async request<T>(method: string): Promise<T> {
        if (method === 'items.query') {
          return { reportRevision: 1, total: 1, groups: [], items: [wtItem] } as T;
        }
        return {} as T;
      },
      onNotification: () => () => {},
      onMenuAction: () => () => {},
      revealScanItem: async () => {},
    revealWorkspacePath: async () => {},
      revealExcludedItem: async () => {},
      revealInventoryItem: async () => {},
      pickDirectory: async () => null,
      getHostPlatform: async () => 'macos',
    };

    const { container } = render(
      <LocaleProvider initialPreference="en">
        <WorktreesView
          visible
          core={new CoreClient(transport)}
          scanId="scan-en"
          reportRevision={1}
          selectionRevision={0}
          isScanning={false}
          isCleaning={false}
          platform="macos"
          effectiveTheme="light"
          repoRoots={[
            { id: 'r1', displayName: 'workspace', path: '/Users/demo/workspace', addedAt: '2026-12-01T00:00:00Z' },
          ]}
          repoRootStatuses={{ r1: false }}
          onAddRepoRoot={vi.fn(async () => {})}
          onRemoveRepoRoot={vi.fn(async () => {})}
          onPickDirectory={vi.fn(async () => null)}
          onToggleItem={vi.fn()}
          onRevealItem={vi.fn()}
          onStartScan={vi.fn()}
          onScanNotFound={vi.fn()}
        />
      </LocaleProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId(`worktree-row-${wtItem.id}`)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('worktrees-scan-folders-btn'));
    expect(screen.getByTestId('worktrees-scan-folders-popover')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(CJK_RE);
  });

  it('renders SafeCleanView without CJK characters in English mode', () => {
    const client = makeClientSummary();
    const summaryWithBuckets = makeReportSummary({
      safeBuckets: [
        { category: 'cache', itemCount: 5, totalBytes: 15_000_000, clientIds: ['cursor'] },
        { category: 'logs', itemCount: 2, totalBytes: 1_500_000, clientIds: ['cursor'] },
      ],
      preservedSessionCount: 12,
      totalReviewSuggestedCount: 3,
      reviewSuggestedSizeBytes: 8_192,
    });
    const emptySummary = makeReportSummary({
      safeBuckets: [],
      preservedSessionCount: 0,
      totalReviewSuggestedCount: 0,
      reviewSuggestedSizeBytes: 0,
    });

    const { container, rerender } = render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <SafeCleanView
          reportSummary={summaryWithBuckets}
          clients={[client]}
          enabledCategories={new Set(['cache', 'logs'])}
          isScanning={false}
          isCleaning={false}
          platform="macos"
          effectiveTheme="light"
          onToggleCategory={vi.fn()}
          onStartSafeClean={vi.fn()}
          onInspectBucket={vi.fn()}
          onInspectReviewSuggested={vi.fn()}
          onSwitchToDetails={vi.fn()}
          onRescan={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByTestId('safe-clean-view')).toBeInTheDocument();
    expect(screen.getByTestId('safe-clean-primary-btn')).toBeInTheDocument();
    expect(screen.getByTestId('safe-promise-strip')).toBeInTheDocument();
    expect(screen.getByTestId('safe-review-callout')).toBeInTheDocument();
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    rerender(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <SafeCleanView
          reportSummary={emptySummary}
          clients={[client]}
          enabledCategories={new Set()}
          isScanning={false}
          isCleaning={false}
          platform="macos"
          effectiveTheme="light"
          onToggleCategory={vi.fn()}
          onStartSafeClean={vi.fn()}
          onInspectBucket={vi.fn()}
          onInspectReviewSuggested={vi.fn()}
          onSwitchToDetails={vi.fn()}
          onRescan={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByTestId('safe-clean-empty-hero')).toBeInTheDocument();
    expect(container.textContent ?? '').not.toMatch(CJK_RE);
  });

  it('renders pure-safe TrashConfirmationModal without CJK characters in English mode', () => {
    const cacheItem = makeBuiltInCacheItem();
    const { container } = render(
      <LocaleProvider initialPreference="en" systemLanguages={() => ['en-US']}>
        <TrashConfirmationModal
          preview={{
            confirmationToken: 'tok-safe-en',
            items: [cacheItem],
            totalBytes: cacheItem.sizeBytes,
            hasNotRecommended: false,
          }}
          platform="macos"
          isExecuting={false}
          staleError={null}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
          onRefreshPreview={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByTestId('trash-modal-toggle-details')).toBeInTheDocument();
    expect(container.textContent ?? '').not.toMatch(CJK_RE);

    fireEvent.click(screen.getByTestId('trash-modal-toggle-details'));
    expect(screen.getByText('~/Library/Application Support/Cursor/Cache')).toBeInTheDocument();
    expect(container.textContent ?? '').not.toMatch(CJK_RE);
  });
});
