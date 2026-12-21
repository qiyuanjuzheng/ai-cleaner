import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  const [error, setError] = useState<string | null>(null);
  const liveSnapshotLoaded = useRef(false);
  const hasDataRef = useRef(data !== null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    hasDataRef.current = data !== null;
  }, [data]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshInventory = useCallback(async (options?: { silent?: boolean }) => {
    if (typeof core.listInventory !== 'function') return;
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setError(null);
    try {
      const res = await core.listInventory();
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (
        !res ||
        !Array.isArray(res.skillEntities) ||
        !Array.isArray(res.mcpServers) ||
        !Array.isArray(res.groups) ||
        !Array.isArray(res.unlinkedMounts)
      ) {
        return;
      }
      setData(res);
      setIsCached(false);
      liveSnapshotLoaded.current = true;
      try {
        window.localStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify(res));
      } catch {
        // Ignore quota / private-mode storage errors
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
      if (!options?.silent) {
        onError(err);
      }
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setIsLoading(false);
      }
    }
  }, [core, onError]);

  const loadInventory = useCallback(() => {
    if (!liveSnapshotLoaded.current) void refreshInventory();
  }, [refreshInventory]);

  const invalidateInventory = useCallback(() => {
    liveSnapshotLoaded.current = false;
    if (hasDataRef.current) {
      setIsCached(true);
    }
  }, []);

  const totalCount = useMemo(() => {
    if (!data) return 0;
    return (data.skillEntities?.length ?? 0) + (data.mcpServers?.length ?? 0);
  }, [data]);

  return { data, isCached, isLoading, error, totalCount, loadInventory, refreshInventory, invalidateInventory };
}
