import { describe, expect, it } from 'vitest';
import type {
  DevCacheSnapshotDTO,
  InventoryListResponse,
  ReportSummaryDTO,
} from '../rpc/types';
import { buildUnifiedCheckupSummary } from './checkupSummary';

function makeReportSummary(overrides: Partial<ReportSummaryDTO> = {}): ReportSummaryDTO {
  return {
    scannedAt: '2026-12-13T00:00:00Z',
    totalBuiltInProfilesCount: 41,
    detectedBuiltInClientsCount: 3,
    skippedProtectedCount: 0,
    totalSizeBytes: 5000,
    recommendedSizeBytes: 3000,
    reviewSuggestedSizeBytes: 2000,
    protectedSizeBytes: 0,
    totalDiskFootprintBytes: 5000,
    totalItemCount: 5,
    totalRecommendedCount: 3,
    totalReviewSuggestedCount: 2,
    totalProtectedItemCount: 0,
    worktreeCount: 0,
    worktreeSizeBytes: 0,
    ...overrides,
  };
}

describe('buildUnifiedCheckupSummary', () => {
  it('aggregates all 4 domains without double counting', () => {
    const devCache: DevCacheSnapshotDTO = {
      snapshotID: 'dc-1',
      scannedAt: '2026-12-13T00:00:00Z',
      items: [
        {
          id: 'devcache:pip:cache',
          toolID: 'pip',
          toolName: 'pip',
          ecosystem: 'python',
          scope: 'globalCache',
          cachePath: '/tmp/pip',
          sizeBytes: 4096,
          sizeIsEstimate: false,
          actionKind: 'trashDirectory',
          status: 'ready',
        },
        {
          id: 'devcache:uv:cache',
          toolID: 'uv',
          toolName: 'uv',
          ecosystem: 'python',
          scope: 'globalCache',
          cachePath: '/tmp/uv',
          sizeBytes: 2048,
          sizeIsEstimate: true,
          actionKind: 'cliPrune',
          status: 'ready',
        },
        {
          id: 'devcache:bun:cache',
          toolID: 'bun',
          toolName: 'Bun',
          ecosystem: 'javascript',
          scope: 'globalCache',
          cachePath: '/tmp/bun',
          sizeBytes: 9999,
          sizeIsEstimate: false,
          actionKind: 'trashDirectory',
          status: 'runningBlocked',
        },
      ],
      totalBytes: 16143,
      readyTrashBytes: 4096,
      readyPruneTotalBytes: 2048,
      configuredRepoRootCount: 1,
    };

    const inventory: InventoryListResponse = {
      revision: 1,
      generatedAt: '2026-12-13T00:00:00Z',
      sources: [],
      rejectedSources: [],
      skillEntities: [],
      unlinkedMounts: [
        {
          entryId: 'u-1',
          sourceId: 's-1',
          clientId: 'cursor',
          name: 'broken-link',
          path: '/tmp/broken-link',
          targetPath: '/tmp/missing',
          kind: 'dangling',
          trust: 'builtIn',
          allowsCleanup: true,
          removable: true,
        },
      ],
      groups: [
        {
          groupId: 'g-1',
          name: 'demo-skill',
          kind: 'duplicateCopies',
          entityIds: ['e-1', 'e-2'],
          keptEntityId: 'e-1',
          removableEntityIds: ['e-2'],
          switchedForDependents: false,
          reclaimableBytes: 1024,
        },
      ],
      mcpServers: [
        {
          entryId: 'm-1',
          sourceId: 's-mcp',
          clientId: 'claude-code',
          name: 'broken-mcp',
          transport: 'stdio',
          args: [],
          envKeys: [],
          headerKeys: [],
          scope: 'global',
          configPath: '/tmp/.claude.json',
          status: 'broken',
          commandOutsidePath: false,
        },
      ],
    };

    const summary = buildUnifiedCheckupSummary({
      aiSelectedBytes: 10_000,
      reportSummary: makeReportSummary({ worktreeCount: 2, worktreeSizeBytes: 5000 }),
      isMainScanning: false,
      devCacheSnapshot: devCache,
      loadingDevCache: false,
      devCacheError: null,
      inventorySnapshot: inventory,
      loadingInventory: false,
      inventoryError: null,
    });

    expect(summary.isAnyDomainLoading).toBe(false);
    expect(summary.otherDomainsReclaimableBytes).toBe(4096 + 2048 + 1024 + 5000);
    expect(summary.totalReclaimableBytes).toBe(10_000 + 4096 + 2048 + 1024 + 5000);
    expect(summary.otherDomainsActionableCount).toBe(2 + 2 + 2);

    const [dc, inv, wt] = summary.domains;
    expect(dc).toMatchObject({
      id: 'devCache',
      status: 'ready',
      reclaimableBytes: 6144,
      itemCount: 2,
      hasEstimate: true,
    });
    expect(inv).toMatchObject({
      id: 'inventory',
      status: 'ready',
      reclaimableBytes: 1024,
      itemCount: 2,
      secondaryCount: 1,
    });
    expect(wt).toMatchObject({
      id: 'worktrees',
      status: 'ready',
      reclaimableBytes: 5000,
      itemCount: 2,
    });
  });

  it('reports loading, error, and clean states independently per domain', () => {
    const summary = buildUnifiedCheckupSummary({
      aiSelectedBytes: 0,
      reportSummary: makeReportSummary({ worktreeCount: 0, worktreeSizeBytes: 0 }),
      isMainScanning: false,
      devCacheSnapshot: null,
      loadingDevCache: true,
      devCacheError: null,
      inventorySnapshot: null,
      loadingInventory: false,
      inventoryError: 'Inventory failed',
    });

    expect(summary.isAnyDomainLoading).toBe(true);
    expect(summary.domains[0].status).toBe('loading');
    expect(summary.domains[1]).toMatchObject({
      id: 'inventory',
      status: 'error',
      errorMessage: 'Inventory failed',
    });
    expect(summary.domains[2].status).toBe('clean');
  });
});
