import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { AppSelection } from '../appExtensions';
import { CoreClient, CoreRpcError } from '../rpc/client';
import type {
  ClientSummaryDTO,
  PlatformKind,
  ReportSummaryDTO,
  ScanProgressNotification,
} from '../rpc/types';

const OVERVIEW_SELECTION = { kind: 'allClients' } as const;

interface UseScanOrchestrationOptions {
  core: CoreClient;
  scanIdRef: MutableRefObject<string | null>;
  isScanning: boolean;
  setIsScanning: Dispatch<SetStateAction<boolean>>;
  isCleaning: boolean;
  isUpdating: boolean;
  sidebarSelectionKind: AppSelection['kind'];
  setSidebarSelection: Dispatch<SetStateAction<AppSelection>>;
  setPlatform: Dispatch<SetStateAction<PlatformKind>>;
  setErrorBanner: Dispatch<SetStateAction<string | null>>;
  setScanId: Dispatch<SetStateAction<string | null>>;
  setReportSummary: Dispatch<SetStateAction<ReportSummaryDTO | null>>;
  setReportRevision: Dispatch<SetStateAction<number>>;
  setClients: Dispatch<SetStateAction<ClientSummaryDTO[]>>;
  clearScanResults: () => void;
  applyCompletedScanSummary: (summary: ReportSummaryDTO) => void;
  refreshHistory: () => Promise<void>;
  refreshExcluded: () => Promise<void>;
  refreshRepoRoots: (silent?: boolean) => Promise<void>;
  refreshDiskCapacity: () => Promise<void>;
  refreshPlugins: (silent?: boolean) => Promise<void>;
  loadDevCaches: (forceRefresh: boolean) => Promise<void>;
  refreshInventory: (options?: { silent?: boolean }) => Promise<void>;
  onError: (err: unknown) => void;
}

export function useScanOrchestration({
  core,
  scanIdRef,
  isScanning,
  setIsScanning,
  isCleaning,
  isUpdating,
  sidebarSelectionKind,
  setSidebarSelection,
  setPlatform,
  setErrorBanner,
  setScanId,
  setReportSummary,
  setReportRevision,
  setClients,
  clearScanResults,
  applyCompletedScanSummary,
  refreshHistory,
  refreshExcluded,
  refreshRepoRoots,
  refreshDiskCapacity,
  refreshPlugins,
  loadDevCaches,
  refreshInventory,
  onError,
}: UseScanOrchestrationOptions) {
  const [activeScanId, setActiveScanId] = useState<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const [scanProgress, setScanProgress] = useState<ScanProgressNotification | null>(null);

  // Initial handshake and bootstrap
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const hello = await core.handshake();
        if (cancelled) return;
        setPlatform(hello.platform);

        // 已保存的主题设置由启动序列与 ThemeProvider 处理，这里不再读取。
        await Promise.allSettled([
          refreshHistory(),
          refreshExcluded(),
          refreshRepoRoots(true),
          refreshDiskCapacity(),
          refreshPlugins(true),
        ]);
      } catch (err) {
        if (!cancelled) {
          onError(err);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    core,
    onError,
    refreshDiskCapacity,
    refreshExcluded,
    refreshHistory,
    refreshPlugins,
    refreshRepoRoots,
    setPlatform,
  ]);

  // 60s heartbeat + disk refresh while visible (ADR 0001 §6.4)
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void core.ping().catch(() => {});
        void refreshDiskCapacity();
      }
    }, 60_000);
    return () => window.clearInterval(interval);
  }, [core, refreshDiskCapacity]);

  // Subscribe to sidecar scan notifications
  useEffect(() => {
    return core.transport.onNotification((note) => {
      if (note.method === 'scan.progress') {
        setScanProgress(note.params);
      } else if (note.method === 'scan.completed') {
        const { scanId: completedScanId, status, reportRevision: nextRev, summary, error } = note.params;
        setIsScanning(false);
        setActiveScanId(null);
        setScanProgress(null);

        if (status === 'completed' && summary) {
          scanIdRef.current = completedScanId;
          setScanId(completedScanId);
          setReportSummary(summary);
          setReportRevision(nextRev);
          applyCompletedScanSummary(summary);
          void core
            .listClients(completedScanId)
            .then((res) => {
              if (scanIdRef.current === completedScanId) setClients(res.clients);
            })
            .catch(onError);
          void refreshDiskCapacity();
        } else if (status === 'failed' && error) {
          onError(new CoreRpcError(error));
        }
      }
    });
  }, [
    applyCompletedScanSummary,
    core,
    onError,
    refreshDiskCapacity,
    scanIdRef,
    setClients,
    setIsScanning,
    setReportRevision,
    setReportSummary,
    setScanId,
  ]);

  const handleStartScan = useCallback(async () => {
    if (isScanning || isCleaning || isUpdating) return;
    setErrorBanner(null);
    clearScanResults();
    cancelRequestedRef.current = false;
    setIsScanning(true);
    setScanProgress(null);
    if (
      sidebarSelectionKind === 'projectSpace' ||
      sidebarSelectionKind === 'history' ||
      sidebarSelectionKind === 'excluded' ||
      sidebarSelectionKind === 'plugins' ||
      sidebarSelectionKind === 'extension'
    ) {
      setSidebarSelection(OVERVIEW_SELECTION);
    }
    try {
      // Kick off secondary domain scans in parallel (detached RPCs; never block main scan progress)
      void loadDevCaches(true);
      void refreshInventory({ silent: true });
      const res = await core.startScan();
      setActiveScanId(res.scanId);
      if (cancelRequestedRef.current) {
        void core.cancelScan(res.scanId).catch(() => {});
      }
    } catch (err) {
      setIsScanning(false);
      setActiveScanId(null);
      onError(err);
    }
  }, [
    clearScanResults,
    core,
    isCleaning,
    isScanning,
    isUpdating,
    loadDevCaches,
    onError,
    refreshInventory,
    setErrorBanner,
    setIsScanning,
    setSidebarSelection,
    sidebarSelectionKind,
  ]);

  const handleCancelScan = useCallback(async () => {
    cancelRequestedRef.current = true;
    if (!activeScanId) return;
    try {
      await core.cancelScan(activeScanId);
    } catch (err) {
      if (err instanceof CoreRpcError && err.errorName === 'SCAN_NOT_FOUND') {
        setIsScanning(false);
        setActiveScanId(null);
        setScanProgress(null);
        return;
      }
      onError(err);
    }
  }, [activeScanId, core, onError, setIsScanning]);

  return {
    scanProgress,
    handleStartScan,
    handleCancelScan,
  };
}
