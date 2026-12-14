import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { I18nContextValue } from '../i18n';
import { CoreClient, CoreRpcError } from '../rpc/client';
import type {
  CleanableItemDTO,
  CleanupResultDTO,
  FilterDTO,
  ReportSummaryDTO,
  ScanCategory,
  ScopeDTO,
  SelectionSummaryDTO,
  TrashPreviewResponse,
} from '../rpc/types';
import type { ItemPageRequest, ItemQueryParams } from './useScanItemPagination';

export const EMPTY_SELECTION: SelectionSummaryDTO = {
  selectionRevision: 0,
  selectedCount: 0,
  selectedBytes: 0,
  hasNotRecommended: false,
};

export function defaultEnabledSafeCategories(summary: ReportSummaryDTO | null): Set<ScanCategory> {
  const next = new Set<ScanCategory>();
  for (const bucket of summary?.safeBuckets ?? []) {
    if (bucket.itemCount > 0) {
      next.add(bucket.category);
    }
  }
  return next;
}

interface UseSelectionAndCleanupOptions {
  core: CoreClient;
  scanId: string | null;
  scanIdRef: MutableRefObject<string | null>;
  isScanning: boolean;
  isCleaning: boolean;
  setIsCleaning: Dispatch<SetStateAction<boolean>>;
  isUpdating: boolean;
  selectionSummary: SelectionSummaryDTO;
  setSelectionSummary: Dispatch<SetStateAction<SelectionSummaryDTO>>;
  currentScope: ScopeDTO;
  effectiveFilter: FilterDTO;
  pageRequestRef: MutableRefObject<ItemPageRequest | null>;
  patchItemToggleIfCurrent: (
    previousParams: ItemQueryParams | undefined,
    itemId: string,
    nextRevision: number,
    forcedSelected?: boolean,
  ) => void;
  setOverviewMode: (mode: 'safe' | 'details') => void;
  setSearchInput: (value: string) => void;
  setFilter: (next: FilterDTO) => void;
  setReportRevision: (rev: number) => void;
  refreshReportSnapshot: (targetScanId: string) => Promise<void>;
  refreshHistory: () => Promise<void>;
  refreshDiskCapacity: () => Promise<void>;
  onError: (err: unknown) => void;
  t: I18nContextValue['t'];
}

export function useSelectionAndCleanup({
  core,
  scanId,
  scanIdRef,
  isScanning,
  isCleaning,
  setIsCleaning,
  isUpdating,
  selectionSummary,
  setSelectionSummary,
  currentScope,
  effectiveFilter,
  pageRequestRef,
  patchItemToggleIfCurrent,
  setOverviewMode,
  setSearchInput,
  setFilter,
  setReportRevision,
  refreshReportSnapshot,
  refreshHistory,
  refreshDiskCapacity,
  onError,
  t,
}: UseSelectionAndCleanupOptions) {
  const [pendingRiskItem, setPendingRiskItem] = useState<CleanableItemDTO | null>(null);
  const [trashPreview, setTrashPreview] = useState<TrashPreviewResponse | null>(null);
  const [trashStaleError, setTrashStaleError] = useState<string | null>(null);
  const [lastCleanupResult, setLastCleanupResult] = useState<CleanupResultDTO | null>(null);
  const [celebrationKey, setCelebrationKey] = useState(0);
  const [enabledSafeCategories, setEnabledSafeCategories] = useState<Set<ScanCategory>>(() => new Set());
  const previewOriginRef = useRef<'safeOverview' | 'manual'>('manual');

  const resetSelectionAndCleanup = useCallback(() => {
    setSelectionSummary(EMPTY_SELECTION);
    setPendingRiskItem(null);
    setTrashPreview(null);
    setTrashStaleError(null);
    setLastCleanupResult(null);
    setEnabledSafeCategories(new Set());
    previewOriginRef.current = 'manual';
  }, [setSelectionSummary]);

  const applyCompletedScanSummary = useCallback((summary: ReportSummaryDTO) => {
    setEnabledSafeCategories(defaultEnabledSafeCategories(summary));
    previewOriginRef.current = 'manual';
    setSelectionSummary(EMPTY_SELECTION);
    setLastCleanupResult(null);
  }, [setSelectionSummary]);

  const handleToggleItem = useCallback(
    async (item: CleanableItemDTO) => {
      if (!scanId || item.hardProtectionReason) return;
      if (!item.selected && item.recommendation === 'notRecommended') {
        setPendingRiskItem(item);
        return;
      }
      const previousParams = pageRequestRef.current?.params;
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggle',
          scope: currentScope,
          filter: effectiveFilter,
          itemIds: [item.id],
        });
        if (scanIdRef.current !== scanId) return;
        // Each acknowledged toggle advances the sidecar by +1; patch pages at rev - 1 so
        // consecutive rapid clicks stay incremental and never mark sibling rows pending.
        patchItemToggleIfCurrent(previousParams, item.id, nextSel.selectionRevision);
        setSelectionSummary((current) => (nextSel.selectionRevision > current.selectionRevision ? nextSel : current));
      } catch (err) {
        if (err instanceof CoreRpcError && err.code === -32005) {
          if (scanIdRef.current === scanId) setPendingRiskItem(item);
        } else {
          onError(err);
        }
      }
    },
    [core, currentScope, effectiveFilter, onError, pageRequestRef, patchItemToggleIfCurrent, scanId, scanIdRef],
  );

  const handleConfirmRisk = useCallback(async () => {
    if (!scanId || !pendingRiskItem) return;
    const target = pendingRiskItem;
    const previousParams = pageRequestRef.current?.params;
    setPendingRiskItem(null);
    try {
      const nextSel = await core.confirmRisk(scanId, target.id);
      if (scanIdRef.current !== scanId) return;
      patchItemToggleIfCurrent(previousParams, target.id, nextSel.selectionRevision, true);
      setSelectionSummary((current) => (nextSel.selectionRevision > current.selectionRevision ? nextSel : current));
    } catch (err) {
      onError(err);
    }
  }, [core, onError, pageRequestRef, patchItemToggleIfCurrent, pendingRiskItem, scanId, scanIdRef]);

  const handleApplySelectionOp = useCallback(
    async (
      op:
        | 'selectRecommendedInScope'
        | 'toggleSection'
        | 'selectAllVisible'
        | 'invertVisible'
        | 'clearVisible'
        | 'clearAll',
      recommendation?: 'recommended' | 'reviewSuggested',
    ) => {
      if (!scanId) return;
      try {
        const nextSel = await core.applySelection({
          scanId,
          op,
          scope: op === 'clearAll' ? null : currentScope,
          filter: op === 'clearAll' || op === 'selectRecommendedInScope' ? null : effectiveFilter,
          recommendation,
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        onError(err);
      }
    },
    [core, currentScope, effectiveFilter, onError, scanId, scanIdRef],
  );

  const handleToggleProjectGroup = useCallback(
    async (projectId: string) => {
      if (!scanId) return;
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggleProjectGroup',
          scope: currentScope,
          filter: effectiveFilter,
          projectId,
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        onError(err);
      }
    },
    [core, currentScope, effectiveFilter, onError, scanId, scanIdRef],
  );

  const handleToggleSafeCategory = useCallback((category: ScanCategory) => {
    setEnabledSafeCategories((prev) => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  }, []);

  const handleInspectBucket = useCallback(
    (category: ScanCategory) => {
      setSearchInput('');
      setFilter({ age: 'all', recommendation: 'recommended', category });
      setOverviewMode('details');
    },
    [setFilter, setOverviewMode, setSearchInput],
  );

  const handleInspectReviewSuggested = useCallback(() => {
    setSearchInput('');
    setFilter({ age: 'all', recommendation: 'reviewSuggested', category: null });
    setOverviewMode('details');
  }, [setFilter, setOverviewMode, setSearchInput]);

  const handleStartSafeClean = useCallback(async () => {
    if (!scanId || isScanning || isCleaning || isUpdating) return;
    const categories = Array.from(enabledSafeCategories);
    if (categories.length === 0) return;
    setTrashStaleError(null);
    previewOriginRef.current = 'safeOverview';
    let appliedSafeSelection = false;
    try {
      const nextSel = await core.applySelection({
        scanId,
        op: 'selectSafeBuckets',
        scope: { kind: 'all' },
        categories,
      });
      if (scanIdRef.current !== scanId) {
        previewOriginRef.current = 'manual';
        return;
      }
      appliedSafeSelection = nextSel.selectedCount > 0;
      setSelectionSummary(nextSel);
      if (nextSel.selectedCount === 0) {
        previewOriginRef.current = 'manual';
        return;
      }
      const preview = await core.previewTrash(scanId);
      if (scanIdRef.current !== scanId) {
        previewOriginRef.current = 'manual';
        return;
      }
      setTrashPreview(preview);
    } catch (err) {
      if (appliedSafeSelection && scanIdRef.current === scanId) {
        try {
          const cleared = await core.applySelection({ scanId, op: 'clearAll', scope: { kind: 'all' } });
          if (scanIdRef.current === scanId) {
            setSelectionSummary(cleared);
          }
        } catch {
          // Best-effort rollback of temporary safe-clean selection
        }
      }
      previewOriginRef.current = 'manual';
      onError(err);
    }
  }, [core, enabledSafeCategories, isCleaning, isScanning, isUpdating, onError, scanId, scanIdRef]);

  const handleCancelTrashPreview = useCallback(() => {
    setTrashPreview(null);
    setTrashStaleError(null);
    if (previewOriginRef.current === 'safeOverview') {
      previewOriginRef.current = 'manual';
      void handleApplySelectionOp('clearAll');
    }
  }, [handleApplySelectionOp]);

  const handleRequestTrash = useCallback(async () => {
    if (!scanId || selectionSummary.selectedCount === 0 || isUpdating) return;
    setTrashStaleError(null);
    try {
      const preview = await core.previewTrash(scanId);
      if (scanIdRef.current === scanId) setTrashPreview(preview);
    } catch (err) {
      onError(err);
    }
  }, [core, isUpdating, onError, scanId, scanIdRef, selectionSummary.selectedCount]);

  const handleExecuteTrash = useCallback(
    async (acknowledgedRisk: boolean) => {
      if (!scanId || !trashPreview || isUpdating) return;
      setIsCleaning(true);
      setTrashStaleError(null);
      try {
        const res = await core.executeTrash({
          scanId,
          confirmationToken: trashPreview.confirmationToken,
          acknowledgedNotRecommendedRisk: acknowledgedRisk,
        });
        previewOriginRef.current = 'manual';
        setTrashPreview(null);
        setReportRevision(res.reportRevision);
        setSelectionSummary(EMPTY_SELECTION);
        setLastCleanupResult(res.result);
        if (
          res.result.trashedCount > 0 &&
          res.result.failedItems.length === 0 &&
          res.result.skippedProtectedItems.length === 0
        ) {
          setCelebrationKey((k) => k + 1);
        }
        if (res.historyError) {
          onError(new CoreRpcError(res.historyError));
        }
        await Promise.all([refreshReportSnapshot(scanId), refreshHistory(), refreshDiskCapacity()]);
      } catch (err) {
        if (err instanceof CoreRpcError && (err.code === -32006 || err.errorName === 'CONFIRMATION_TOKEN_INVALID')) {
          setTrashStaleError(t('app.trashStale'));
        } else {
          const shouldRollbackSafeSelection = previewOriginRef.current === 'safeOverview';
          previewOriginRef.current = 'manual';
          setTrashPreview(null);
          if (shouldRollbackSafeSelection && scanIdRef.current === scanId) {
            try {
              const cleared = await core.applySelection({ scanId, op: 'clearAll', scope: { kind: 'all' } });
              if (scanIdRef.current === scanId) {
                setSelectionSummary(cleared);
              }
            } catch {
              // Best-effort rollback of temporary safe-clean selection
            }
          }
          onError(err);
        }
      } finally {
        setIsCleaning(false);
      }
    },
    [
      core,
      isUpdating,
      onError,
      refreshDiskCapacity,
      refreshHistory,
      refreshReportSnapshot,
      scanId,
      scanIdRef,
      setReportRevision,
      t,
      trashPreview,
    ],
  );

  const handleToggleWorktreeItem = useCallback(
    async (item: CleanableItemDTO) => {
      if (!scanId || item.hardProtectionReason) return;
      if (!item.selected && item.recommendation === 'notRecommended') {
        setPendingRiskItem(item);
        return;
      }
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggle',
          scope: { kind: 'worktrees' },
          itemIds: [item.id],
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        if (err instanceof CoreRpcError && err.code === -32005) {
          if (scanIdRef.current === scanId) setPendingRiskItem(item);
        } else {
          onError(err);
        }
      }
    },
    [core, onError, scanId, scanIdRef],
  );

  const handleToggleProjectSpaceItem = useCallback(
    async (item: CleanableItemDTO, projectId: string) => {
      if (!scanId || item.hardProtectionReason) return;
      if (!item.selected && item.recommendation === 'notRecommended') {
        setPendingRiskItem(item);
        return;
      }
      try {
        const nextSel = await core.applySelection({
          scanId,
          op: 'toggle',
          scope: { kind: 'projectSpace', projectId },
          itemIds: [item.id],
        });
        if (scanIdRef.current === scanId) setSelectionSummary(nextSel);
      } catch (err) {
        if (err instanceof CoreRpcError && err.code === -32005) {
          if (scanIdRef.current === scanId) setPendingRiskItem(item);
        } else {
          onError(err);
        }
      }
    },
    [core, onError, scanId, scanIdRef],
  );

  const handleToggleProjectSpaceSessions = useCallback(
    async (sessions: CleanableItemDTO[], selectAll: boolean) => {
      if (!scanId) return;
      const targetIds = sessions
        .filter(
          (s) =>
            s.bulkSelectable &&
            !s.hardProtectionReason &&
            s.recommendation !== 'notRecommended' &&
            (selectAll ? !s.selected : s.selected),
        )
        .map((s) => s.id);
      if (targetIds.length === 0) return;
      try {
        let latest = selectionSummary;
        for (let i = 0; i < targetIds.length; i += 500) {
          if (scanIdRef.current !== scanId) return;
          latest = await core.applySelection({
            scanId,
            op: 'toggle',
            scope: { kind: 'all' },
            itemIds: targetIds.slice(i, i + 500),
          });
        }
        if (scanIdRef.current === scanId) setSelectionSummary(latest);
      } catch (err) {
        onError(err);
      }
    },
    [core, onError, scanId, scanIdRef, selectionSummary],
  );

  const handleToggleProjectSpaceProtection = useCallback(
    async (projectId: string, nextProtected: boolean) => {
      if (!scanId) return;
      try {
        const res = await core.setProjectSpaceProtection(scanId, projectId, nextProtected);
        if (scanIdRef.current !== scanId) return;
        setSelectionSummary(res.selection);
        setReportRevision(res.reportRevision);
        await refreshReportSnapshot(scanId);
      } catch (err) {
        onError(err);
      }
    },
    [core, onError, refreshReportSnapshot, scanId, scanIdRef, setReportRevision],
  );

  return {
    pendingRiskItem,
    setPendingRiskItem,
    trashPreview,
    trashStaleError,
    lastCleanupResult,
    setLastCleanupResult,
    celebrationKey,
    enabledSafeCategories,
    previewOriginRef,
    resetSelectionAndCleanup,
    applyCompletedScanSummary,
    handleToggleItem,
    handleConfirmRisk,
    handleApplySelectionOp,
    handleToggleProjectGroup,
    handleToggleSafeCategory,
    handleInspectBucket,
    handleInspectReviewSuggested,
    handleStartSafeClean,
    handleCancelTrashPreview,
    handleRequestTrash,
    handleExecuteTrash,
    handleToggleWorktreeItem,
    handleToggleProjectSpaceItem,
    handleToggleProjectSpaceSessions,
    handleToggleProjectSpaceProtection,
  };
}
