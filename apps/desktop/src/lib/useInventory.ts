import { useCallback, useMemo, useRef, useState } from 'react';
import type { CoreClient } from '../rpc/client';
import type { InventoryListResponse, MCPServerDTO, SkillEntityDTO } from '../rpc/types';

const INVENTORY_CACHE_KEY = 'aicleaner.inventory.lastSnapshot.v1';

export function useInventory(core: CoreClient, onError: (error: unknown) => void) {
  const [data, setData] = useState<InventoryListResponse | null>(() => {
    try {
      const raw = window.localStorage.getItem(INVENTORY_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<InventoryListResponse> | null;
      if (
        parsed &&
        typeof parsed.revision === 'number' &&
        Array.isArray(parsed.skillEntities) &&
        Array.isArray(parsed.unlinkedMounts) &&
        Array.isArray(parsed.groups) &&
        Array.isArray(parsed.sources) &&
        Array.isArray(parsed.rejectedSources) &&
        Array.isArray(parsed.mcpServers) &&
        parsed.skillEntities.every(
          (e) => e !== null && typeof e === 'object' && Array.isArray((e as Partial<SkillEntityDTO>).depsUnknown),
        ) &&
        parsed.mcpServers.every(
          (s) =>
            s !== null &&
            typeof s === 'object' &&
            typeof (s as Partial<MCPServerDTO>).commandOutsidePath === 'boolean',
        )
      ) {
        return parsed as InventoryListResponse;
      }
      window.localStorage.removeItem(INVENTORY_CACHE_KEY);
    } catch {
      // Ignore storage / parse failures
    }
    return null;
  });
  const [isCached, setIsCached] = useState<boolean>(() => data !== null);
  const [isLoading, setIsLoading] = useState(false);
  const liveSnapshotLoaded = useRef(false);

  const refreshInventory = useCallback(async () => {
    if (typeof core.listInventory !== 'function') return;
    setIsLoading(true);
    try {
      const res = await core.listInventory();
      setData(res);
      setIsCached(false);
      liveSnapshotLoaded.current = true;
      try {
        window.localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(res));
      } catch {
        // Ignore quota / private-mode storage errors
      }
    } catch (err) {
      onError(err);
    } finally {
      setIsLoading(false);
    }
  }, [core, onError]);

  const loadInventory = useCallback(() => {
    if (!liveSnapshotLoaded.current) void refreshInventory();
  }, [refreshInventory]);

  const invalidateInventory = useCallback(() => {
    liveSnapshotLoaded.current = false;
  }, []);

  const issueCount = useMemo(() => {
    if (!data) return 0;
    const dupGroups = data.groups.filter((g) => g.kind === 'duplicateCopies').length;
    const dangling = data.unlinkedMounts.filter((m) => m.kind === 'dangling').length;
    return dupGroups + dangling;
  }, [data]);

  return { data, isCached, isLoading, issueCount, loadInventory, refreshInventory, invalidateInventory };
}
