import { useCallback, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { CoreClient } from '../rpc/client';
import type {
  DevCacheExecuteResultDTO,
  DevCachePreviewResultDTO,
  DevCacheSnapshotDTO,
} from '../rpc/types';

interface UseDevCachesManagerOptions {
  core: CoreClient;
  onError: (err: unknown) => void;
  refreshHistory: () => Promise<void>;
  refreshDiskCapacity: () => Promise<void>;
  refreshRepoRoots: (silent?: boolean) => Promise<void>;
}

export function useDevCachesManager({
  core,
  onError,
  refreshHistory,
  refreshDiskCapacity,
  refreshRepoRoots,
}: UseDevCachesManagerOptions) {
  const { t, localizeError } = useI18n();
  const [devCacheSnapshot, setDevCacheSnapshot] = useState<DevCacheSnapshotDTO | null>(null);
  const [loadingDevCache, setLoadingDevCache] = useState(false);
  const [devCacheError, setDevCacheError] = useState<string | null>(null);
  const devCacheLoadedRef = useRef(false);

  const loadDevCaches = useCallback(
    async (forceRefresh: boolean) => {
      if (typeof core.scanDevCaches !== 'function') return;
      if (!forceRefresh && devCacheLoadedRef.current) return;
      setLoadingDevCache(true);
      setDevCacheError(null);
      try {
        const snap = await core.scanDevCaches(forceRefresh);
        if (!snap || !Array.isArray(snap.items)) return;
        setDevCacheSnapshot(snap);
        devCacheLoadedRef.current = true;
      } catch (err) {
        setDevCacheError(localizeError(err));
      } finally {
        setLoadingDevCache(false);
      }
    },
    [core, localizeError],
  );

  const handlePreviewDevCache = useCallback(
    async (snapshotID: string, itemIDs: string[]): Promise<DevCachePreviewResultDTO | null> => {
      try {
        return await core.previewDevCacheCleanup(snapshotID, itemIDs);
      } catch (err) {
        onError(err);
        return null;
      }
    },
    [core, onError],
  );

  const handleExecuteDevCache = useCallback(
    async (snapshotID: string, itemIDs: string[]): Promise<DevCacheExecuteResultDTO | null> => {
      try {
        const res = await core.executeDevCacheCleanup(snapshotID, itemIDs);
        setDevCacheSnapshot(res.snapshot);
        devCacheLoadedRef.current = true;
        void refreshHistory();
        void refreshDiskCapacity();
        return res;
      } catch (err) {
        onError(err);
        return null;
      }
    },
    [core, onError, refreshDiskCapacity, refreshHistory],
  );

  const handleRevealDevCachePath = useCallback(
    async (snapshotID: string, itemID: string) => {
      try {
        await core.revealDevCacheItem(snapshotID, itemID);
      } catch (err) {
        onError(err);
      }
    },
    [core, onError],
  );

  const handleAddDevCacheRepoRootPath = useCallback(
    async (path: string) => {
      await core.addRepoRoot({ path });
      await refreshRepoRoots(true);
      await loadDevCaches(true);
    },
    [core, loadDevCaches, refreshRepoRoots],
  );

  const handleAddDevCacheRepoRoot = useCallback(async () => {
    try {
      const picked = await core.transport.pickDirectory(t('worktrees.scanFolders.pickTitle'));
      if (!picked) return;
      await handleAddDevCacheRepoRootPath(picked);
    } catch (err) {
      onError(err);
    }
  }, [core, handleAddDevCacheRepoRootPath, onError, t]);

  const handleRemoveDevCacheRepoRoot = useCallback(
    async (id: string) => {
      await core.removeRepoRoot(id);
      await refreshRepoRoots(true);
      await loadDevCaches(true);
    },
    [core, loadDevCaches, refreshRepoRoots],
  );

  return {
    devCacheSnapshot,
    loadingDevCache,
    devCacheError,
    loadDevCaches,
    handlePreviewDevCache,
    handleExecuteDevCache,
    handleRevealDevCachePath,
    handleAddDevCacheRepoRoot,
    handleAddDevCacheRepoRootPath,
    handleRemoveDevCacheRepoRoot,
  };
}
