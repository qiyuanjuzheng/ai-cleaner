import { useCallback, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { AppSelection } from '../appExtensions';
import type { I18nContextValue } from '../i18n';
import { CoreClient, CoreRpcError } from '../rpc/client';
import type {
  CleanableItemDTO,
  CleanupHistoryRecordDTO,
  DiskCapacityDTO,
  ExcludedItemRecordDTO,
  SelectionSummaryDTO,
} from '../rpc/types';

interface UsePersistedStoresOptions {
  core: CoreClient;
  scanId: string | null;
  scanIdRef: MutableRefObject<string | null>;
  sidebarSelection: AppSelection;
  setReportRevision: Dispatch<SetStateAction<number>>;
  setSelectionSummary: (summary: SelectionSummaryDTO) => void;
  refreshReportSnapshot: (targetScanId: string) => Promise<void>;
  showToast: (message: string, durationMs?: number) => void;
  localizeItem: (item: CleanableItemDTO) => { preferredTitle: string };
  t: I18nContextValue['t'];
  onError: (err: unknown) => void;
}

export function usePersistedStores({
  core,
  scanId,
  scanIdRef,
  sidebarSelection,
  setReportRevision,
  setSelectionSummary,
  refreshReportSnapshot,
  showToast,
  localizeItem,
  t,
  onError,
}: UsePersistedStoresOptions) {
  const [historyRecords, setHistoryRecords] = useState<CleanupHistoryRecordDTO[]>([]);
  const [excludedRecords, setExcludedRecords] = useState<ExcludedItemRecordDTO[]>([]);
  const [excludedStatuses, setExcludedStatuses] = useState<Record<string, boolean>>({});
  const [diskCapacity, setDiskCapacity] = useState<DiskCapacityDTO | null>(null);
  const [diskUnavailable, setDiskUnavailable] = useState(false);

  const refreshHistory = useCallback(async () => {
    try {
      const res = await core.listHistory();
      setHistoryRecords(res.records);
    } catch (err) {
      onError(err);
    }
  }, [core, onError]);

  const refreshExcluded = useCallback(async () => {
    try {
      const res = await core.listExcluded();
      setExcludedRecords(res.records);
      setExcludedStatuses(res.statuses);
    } catch (err) {
      onError(err);
    }
  }, [core, onError]);

  const refreshDiskCapacity = useCallback(async () => {
    try {
      const cap = await core.getDiskCapacity();
      setDiskCapacity(cap);
      setDiskUnavailable(cap.total === null || cap.available === null);
    } catch {
      setDiskUnavailable(true);
    }
  }, [core]);

  const handleExcludeItem = useCallback(
    async (item: CleanableItemDTO) => {
      if (!scanId) return;
      try {
        const res = await core.addExcluded(scanId, item.id);
        setReportRevision(res.reportRevision);
        await Promise.all([refreshReportSnapshot(scanId), refreshExcluded()]);
        showToast(t('app.excludedToast', { name: localizeItem(item).preferredTitle }));
      } catch (err) {
        onError(err);
      }
    },
    [core, localizeItem, onError, refreshExcluded, refreshReportSnapshot, scanId, setReportRevision, showToast, t],
  );

  const handleExcludeProjectGroup = useCallback(
    async (projectId: string, name: string) => {
      if (!scanId || sidebarSelection.kind !== 'client') return;
      try {
        const res = await core.addExcludedProject(scanId, sidebarSelection.clientId, projectId);
        if (scanIdRef.current === scanId) {
          setReportRevision(res.reportRevision);
          setSelectionSummary(res.selection);
        }
        await Promise.all([refreshReportSnapshot(scanId), refreshExcluded()]);
        showToast(t('app.excludedToast', { name }));
      } catch (err) {
        onError(err);
      }
    },
    [
      core,
      onError,
      refreshExcluded,
      refreshReportSnapshot,
      scanId,
      scanIdRef,
      setReportRevision,
      setSelectionSummary,
      showToast,
      sidebarSelection,
      t,
    ],
  );

  const handleRestoreExcluded = useCallback(
    async (id: string) => {
      try {
        await core.restoreExcluded(id);
        await refreshExcluded();
        if (scanId) {
          setReportRevision((r) => r + 1);
          await refreshReportSnapshot(scanId);
        }
      } catch (err) {
        onError(err);
      }
    },
    [core, onError, refreshExcluded, refreshReportSnapshot, scanId, setReportRevision],
  );

  const handleRestoreAllExcluded = useCallback(async () => {
    try {
      await core.restoreAllExcluded();
      await refreshExcluded();
      if (scanId) {
        setReportRevision((r) => r + 1);
        await refreshReportSnapshot(scanId);
      }
    } catch (err) {
      onError(err);
    }
  }, [core, onError, refreshExcluded, refreshReportSnapshot, scanId, setReportRevision]);

  const handleDeleteHistoryRecord = useCallback(
    async (id: string) => {
      try {
        await core.deleteHistory(id);
        await refreshHistory();
      } catch (err) {
        onError(err);
      }
    },
    [core, onError, refreshHistory],
  );

  const handleClearHistory = useCallback(async () => {
    try {
      await core.clearHistory();
      await refreshHistory();
    } catch (err) {
      onError(err);
    }
  }, [core, onError, refreshHistory]);

  const handleRevealExcluded = useCallback(
    (rec: ExcludedItemRecordDTO) => {
      void core.transport.revealExcludedItem(rec.id).catch(onError);
    },
    [core, onError],
  );

  const handleRevealInventoryItem = useCallback(
    async (entryId: string) => {
      if (typeof core.revealInventoryItem !== 'function') return;
      try {
        await core.revealInventoryItem(entryId);
      } catch (err) {
        onError(err);
      }
    },
    [core, onError],
  );

  const handlePreviewInventoryCleanup = useCallback(
    async (entryIds: string[]) => {
      try {
        return await core.previewInventoryCleanup(entryIds);
      } catch (err) {
        if (err instanceof CoreRpcError && (err.code === -32602 || err.code === -32006)) {
          return null;
        }
        onError(err);
        throw err;
      }
    },
    [core, onError],
  );

  const handleExecuteInventoryCleanup = useCallback(
    async (token: string) => {
      try {
        const res = await core.executeInventoryCleanup(token);
        if (res.historyError) {
          onError(new CoreRpcError(res.historyError));
        }
        if (res.result.trashedItems.length > 0 || res.historyRecord) {
          void refreshHistory();
          void refreshDiskCapacity();
        }
        return res;
      } catch (err) {
        if (err instanceof CoreRpcError && (err.code === -32602 || err.code === -32006)) {
          return null;
        }
        onError(err);
        throw err;
      }
    },
    [core, onError, refreshDiskCapacity, refreshHistory],
  );

  return {
    historyRecords,
    excludedRecords,
    excludedStatuses,
    diskCapacity,
    diskUnavailable,
    refreshHistory,
    refreshExcluded,
    refreshDiskCapacity,
    handleExcludeItem,
    handleExcludeProjectGroup,
    handleRestoreExcluded,
    handleRestoreAllExcluded,
    handleDeleteHistoryRecord,
    handleClearHistory,
    handleRevealExcluded,
    handleRevealInventoryItem,
    handlePreviewInventoryCleanup,
    handleExecuteInventoryCleanup,
  };
}
