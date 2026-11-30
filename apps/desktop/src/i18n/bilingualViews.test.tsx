import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { AddCustomDirectoryModal } from '../components/AddCustomDirectoryModal';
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
import { ExcludedItemsView } from '../views/ExcludedItemsView';
import { ItemListView } from '../views/ItemListView';
import { ProjectSessionsView } from '../views/ProjectSessionsView';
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

function makeReportSummary(): ReportSummaryDTO {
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
  };
}

describe('English views and modals', () => {
  it('renders core views and modals in English with zero residual CJK characters', async () => {
    const item = makeBuiltInCacheItem();
    const tempItem = makeTempStructuredItem();
    const client = makeClientSummary();
    const summary = makeReportSummary();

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
            onStartScan={vi.fn()}
            hasScanResults
            isScanning={false}
            isCleaning={false}
            isUpdating={false}
            platform="macos"
          />

          <Sidebar
            selection={{ kind: 'allClients' }}
            onSelect={vi.fn()}
            isScanning={false}
            reportSummary={summary}
            clients={[client]}
            customDirs={[]}
            onOpenAddCustom={vi.fn()}
            onRemoveCustomDir={vi.fn()}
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
              reviewBytes: 4096,
              reviewCount: 1,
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
                itemCount: 1,
                totalBytes: 4096,
                allBulkSelected: false,
              },
            ]}
            total={2}
            pageItems={new Map([[0, [item, tempItem]]])}
            inFlightPages={new Set()}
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

          <ProjectSessionsView
            core={null as unknown as CoreClient}
            scanId={null}
            client={client}
            reportRevision={0}
            selectionRevision={0}
            isBusy={false}
            platform="macos"
            onBackToClient={vi.fn()}
            onToggleSessionItem={vi.fn().mockResolvedValue(undefined)}
            onSelectAllSessions={vi.fn().mockResolvedValue(undefined)}
            onToggleProtection={vi.fn().mockResolvedValue(undefined)}
            onInspectFullTitle={vi.fn()}
            onRevealItem={vi.fn()}
            onScanNotFound={vi.fn()}
            onStartScan={vi.fn()}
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
          <AddCustomDirectoryModal
            platform="macos"
            onClose={vi.fn()}
            onPickDirectory={vi.fn().mockResolvedValue(null)}
            onValidate={vi.fn().mockResolvedValue({ ok: true, normalizedPath: '/tmp', defaultDisplayName: 'tmp' })}
            onSubmit={vi.fn().mockResolvedValue(undefined)}
          />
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
    expect(screen.getAllByText('Cleanup History').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Excluded').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Move to Trash').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Other AI Tool Temp Files').length).toBeGreaterThan(0);
    expect(screen.getByText(/Modified recently \(within 24h\)/i)).toBeInTheDocument();
    expect(screen.getByText('Cursor App Data')).toBeInTheDocument();

    // Zero leftover CJK characters anywhere in the English DOM
    const visibleText = container.textContent ?? '';
    expect(visibleText).not.toMatch(CJK_RE);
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
          case 'customDirs.list':
            return { directories: [] } as T;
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

    // Switch back to zh-CN without rescanning
    fireEvent.click(screen.getByTestId('toolbar-language'));
    fireEvent.click(screen.getByTestId('language-option-zh-CN'));

    await waitFor(() => {
      expect(screen.getByTestId('dashboard-title')).toHaveTextContent('空间总览');
    });
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(scanStartCalls).toBe(1);
  });
});
