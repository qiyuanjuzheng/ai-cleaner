import type {
  DevCacheSnapshotDTO,
  InventoryListResponse,
  ReportSummaryDTO,
} from '../rpc/types';

export type CheckupDomainId = 'devCache' | 'inventory' | 'worktrees';

export type CheckupDomainStatus = 'idle' | 'loading' | 'ready' | 'clean' | 'error';

export interface CheckupDomainCardSummary {
  readonly id: CheckupDomainId;
  readonly status: CheckupDomainStatus;
  readonly reclaimableBytes: number;
  readonly itemCount: number;
  /** True when reclaimableBytes includes CLI prune size estimates (DevCache). */
  readonly hasEstimate: boolean;
  /** Auxiliary issue count (e.g. broken/degraded MCP servers in Inventory). */
  readonly secondaryCount: number;
  readonly errorMessage?: string | null;
}

export interface UnifiedCheckupInput {
  readonly aiSelectedBytes: number;
  readonly reportSummary: ReportSummaryDTO;
  readonly isMainScanning: boolean;
  readonly devCacheSnapshot: DevCacheSnapshotDTO | null;
  readonly loadingDevCache: boolean;
  readonly devCacheError: string | null;
  readonly inventorySnapshot: InventoryListResponse | null;
  readonly loadingInventory: boolean;
  readonly inventoryError: string | null;
}

export interface UnifiedCheckupSummary {
  readonly domains: readonly CheckupDomainCardSummary[];
  /** Selected AI safe buckets + DevCache ready + Inventory duplicates + Worktrees. */
  readonly totalReclaimableBytes: number;
  /** Combined reclaimable bytes across the 3 non-AI-safe-bucket domains. */
  readonly otherDomainsReclaimableBytes: number;
  /** Total actionable items across the 3 secondary domains. */
  readonly otherDomainsActionableCount: number;
  readonly isAnyDomainLoading: boolean;
}

export function buildUnifiedCheckupSummary(input: UnifiedCheckupInput): UnifiedCheckupSummary {
  const devCacheCard = summarizeDevCache(
    input.devCacheSnapshot,
    input.loadingDevCache,
    input.devCacheError,
  );
  const inventoryCard = summarizeInventory(
    input.inventorySnapshot,
    input.loadingInventory,
    input.inventoryError,
  );
  const worktreesCard = summarizeWorktrees(input.reportSummary, input.isMainScanning);

  const domains: readonly CheckupDomainCardSummary[] = [
    devCacheCard,
    inventoryCard,
    worktreesCard,
  ];

  const otherDomainsReclaimableBytes =
    devCacheCard.reclaimableBytes +
    inventoryCard.reclaimableBytes +
    worktreesCard.reclaimableBytes;

  const otherDomainsActionableCount =
    devCacheCard.itemCount + inventoryCard.itemCount + worktreesCard.itemCount;

  const totalReclaimableBytes = Math.max(0, input.aiSelectedBytes) + otherDomainsReclaimableBytes;

  const isAnyDomainLoading =
    input.isMainScanning || input.loadingDevCache || input.loadingInventory;

  return {
    domains,
    totalReclaimableBytes,
    otherDomainsReclaimableBytes,
    otherDomainsActionableCount,
    isAnyDomainLoading,
  };
}

function summarizeDevCache(
  snapshot: DevCacheSnapshotDTO | null,
  loading: boolean,
  error: string | null,
): CheckupDomainCardSummary {
  if (loading && !snapshot) {
    return {
      id: 'devCache',
      status: 'loading',
      reclaimableBytes: 0,
      itemCount: 0,
      hasEstimate: false,
      secondaryCount: 0,
    };
  }
  if (error && !snapshot) {
    return {
      id: 'devCache',
      status: 'error',
      reclaimableBytes: 0,
      itemCount: 0,
      hasEstimate: false,
      secondaryCount: 0,
      errorMessage: error,
    };
  }
  if (!snapshot) {
    return {
      id: 'devCache',
      status: 'idle',
      reclaimableBytes: 0,
      itemCount: 0,
      hasEstimate: false,
      secondaryCount: 0,
    };
  }
  const readyItems = snapshot.items.filter((item) => item.status === 'ready');
  const reclaimableBytes = Math.max(0, snapshot.readyTrashBytes) + Math.max(0, snapshot.readyPruneTotalBytes);
  const hasEstimate = snapshot.readyPruneTotalBytes > 0;
  return {
    id: 'devCache',
    status: readyItems.length > 0 ? 'ready' : 'clean',
    reclaimableBytes,
    itemCount: readyItems.length,
    hasEstimate,
    secondaryCount: 0,
  };
}

function summarizeInventory(
  snapshot: InventoryListResponse | null,
  loading: boolean,
  error: string | null,
): CheckupDomainCardSummary {
  if (loading && !snapshot) {
    return {
      id: 'inventory',
      status: 'loading',
      reclaimableBytes: 0,
      itemCount: 0,
      hasEstimate: false,
      secondaryCount: 0,
    };
  }
  if (error && !snapshot) {
    return {
      id: 'inventory',
      status: 'error',
      reclaimableBytes: 0,
      itemCount: 0,
      hasEstimate: false,
      secondaryCount: 0,
      errorMessage: error,
    };
  }
  if (!snapshot) {
    return {
      id: 'inventory',
      status: 'idle',
      reclaimableBytes: 0,
      itemCount: 0,
      hasEstimate: false,
      secondaryCount: 0,
    };
  }
  let duplicateCopyCount = 0;
  let duplicateBytes = 0;
  for (const group of snapshot.groups) {
    duplicateCopyCount += group.removableEntityIds.length;
    duplicateBytes += Math.max(0, group.reclaimableBytes);
  }
  const danglingCount = snapshot.unlinkedMounts.filter((mount) => mount.removable).length;
  const mcpIssueCount = snapshot.mcpServers.filter(
    (server) => server.status === 'broken' || server.status === 'warn',
  ).length;
  const itemCount = duplicateCopyCount + danglingCount;
  return {
    id: 'inventory',
    status: itemCount > 0 || mcpIssueCount > 0 ? 'ready' : 'clean',
    reclaimableBytes: duplicateBytes,
    itemCount,
    hasEstimate: false,
    secondaryCount: mcpIssueCount,
  };
}

function summarizeWorktrees(
  reportSummary: ReportSummaryDTO,
  isMainScanning: boolean,
): CheckupDomainCardSummary {
  const itemCount = Math.max(0, reportSummary.worktreeCount ?? 0);
  const reclaimableBytes = Math.max(0, reportSummary.worktreeSizeBytes ?? 0);
  if (isMainScanning && itemCount === 0 && reclaimableBytes === 0) {
    return {
      id: 'worktrees',
      status: 'loading',
      reclaimableBytes: 0,
      itemCount: 0,
      hasEstimate: false,
      secondaryCount: 0,
    };
  }
  return {
    id: 'worktrees',
    status: itemCount > 0 ? 'ready' : 'clean',
    reclaimableBytes,
    itemCount,
    hasEstimate: false,
    secondaryCount: 0,
  };
}
