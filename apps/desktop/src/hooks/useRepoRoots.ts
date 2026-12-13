import { useCallback, useState } from 'react';
import type { CoreClient } from '../rpc/client';
import type { RepoRootDTO } from '../rpc/types';

interface UseRepoRootsOptions {
  core: CoreClient;
  onError: (err: unknown) => void;
}

export function useRepoRoots({ core, onError }: UseRepoRootsOptions) {
  const [repoRoots, setRepoRoots] = useState<RepoRootDTO[]>([]);
  const [repoRootStatuses, setRepoRootStatuses] = useState<Record<string, boolean>>({});

  const refreshRepoRoots = useCallback(
    async (silent = false) => {
      if (typeof core.listRepoRoots !== 'function') return;
      try {
        const res = await core.listRepoRoots();
        if (res && Array.isArray(res.roots)) {
          setRepoRoots(res.roots);
          setRepoRootStatuses(res.statuses ?? {});
        }
      } catch (err) {
        if (!silent) {
          onError(err);
        }
      }
    },
    [core, onError],
  );

  const handleAddRepoRoot = useCallback(
    async (path: string) => {
      await core.addRepoRoot({ path });
      await refreshRepoRoots();
    },
    [core, refreshRepoRoots],
  );

  const handleRemoveRepoRoot = useCallback(
    async (id: string) => {
      await core.removeRepoRoot(id);
      await refreshRepoRoots();
    },
    [core, refreshRepoRoots],
  );

  return {
    repoRoots,
    repoRootStatuses,
    refreshRepoRoots,
    handleAddRepoRoot,
    handleRemoveRepoRoot,
  };
}
