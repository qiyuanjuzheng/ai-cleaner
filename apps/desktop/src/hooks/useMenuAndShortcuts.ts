import { useCallback, useEffect, useMemo, type Dispatch, type SetStateAction } from 'react';
import type { AppSelection } from '../appExtensions';
import type { I18nContextValue } from '../i18n';
import { matchShortcutEvent } from '../lib/shortcuts';
import { resolveToolbarRefresh } from '../lib/toolbarRefresh';
import { CoreClient } from '../rpc/client';
import type { MenuActionId, PlatformKind, ReportSummaryDTO } from '../rpc/types';

interface UseMenuAndShortcutsOptions {
  core: CoreClient;
  sidebarSelection: AppSelection;
  setSidebarSelection: Dispatch<SetStateAction<AppSelection>>;
  reportSummary: ReportSummaryDTO | null;
  isListPage: boolean;
  showSafeOverview: boolean;
  isScanning: boolean;
  isCleaning: boolean;
  isUpdating: boolean;
  loadingDevCache: boolean;
  loadingInventory: boolean;
  loadingPlugins: boolean;
  platform: PlatformKind;
  t: I18nContextValue['t'];
  onStartScan: () => Promise<void>;
  loadDevCaches: (forceRefresh: boolean) => Promise<void>;
  refreshInventory: (options?: { silent?: boolean }) => Promise<void>;
  onReloadPlugins: () => Promise<void>;
  handleCheckUpdates: (options?: { silent?: boolean }) => Promise<void>;
  onApplySelectionOp: (
    op:
      | 'selectRecommendedInScope'
      | 'toggleSection'
      | 'selectAllVisible'
      | 'invertVisible'
      | 'clearVisible'
      | 'clearAll',
    recommendation?: 'recommended' | 'reviewSuggested',
  ) => Promise<void>;
}

export function useMenuAndShortcuts({
  core,
  sidebarSelection,
  setSidebarSelection,
  reportSummary,
  isListPage,
  showSafeOverview,
  isScanning,
  isCleaning,
  isUpdating,
  loadingDevCache,
  loadingInventory,
  loadingPlugins,
  platform,
  t,
  onStartScan,
  loadDevCaches,
  refreshInventory,
  onReloadPlugins,
  handleCheckUpdates,
  onApplySelectionOp,
}: UseMenuAndShortcutsOptions) {
  const toolbarRefreshAction = useMemo(
    () =>
      resolveToolbarRefresh({
        selection: sidebarSelection,
        hasScanResults: reportSummary !== null,
        isScanning,
        isCleaning,
        isUpdating,
        loadingDevCache,
        loadingInventory,
        loadingPlugins,
        platform,
        t,
        onStartScan: () => void onStartScan(),
        onRefreshDevCache: () => void loadDevCaches(true),
        onRefreshInventory: () => void refreshInventory(),
        onReloadPlugins: () => void onReloadPlugins(),
      }),
    [
      isCleaning,
      isScanning,
      isUpdating,
      loadDevCaches,
      loadingDevCache,
      loadingInventory,
      loadingPlugins,
      onReloadPlugins,
      onStartScan,
      platform,
      refreshInventory,
      reportSummary,
      sidebarSelection,
      t,
    ],
  );

  // Unified menu & keyboard shortcut dispatch
  const handleMenuAction = useCallback(
    (action: MenuActionId) => {
      switch (action) {
        case 'app.checkForUpdates':
          void handleCheckUpdates();
          break;
        case 'scan.start':
          if (toolbarRefreshAction) {
            if (!toolbarRefreshAction.disabled) toolbarRefreshAction.onRefresh();
          } else {
            void onStartScan();
          }
          break;
        case 'nav.history':
          setSidebarSelection({ kind: 'history' });
          break;
        case 'nav.excluded':
          setSidebarSelection({ kind: 'excluded' });
          break;
        case 'selection.recommended':
          if (isListPage && !showSafeOverview) void onApplySelectionOp('selectRecommendedInScope');
          break;
        case 'selection.selectAll':
          if (isListPage && !showSafeOverview) void onApplySelectionOp('selectAllVisible');
          break;
        case 'selection.invert':
          if (isListPage && !showSafeOverview) void onApplySelectionOp('invertVisible');
          break;
        case 'selection.clear':
          void onApplySelectionOp('clearAll');
          break;
      }
    },
    [
      handleCheckUpdates,
      isListPage,
      onApplySelectionOp,
      onStartScan,
      setSidebarSelection,
      showSafeOverview,
      toolbarRefreshAction,
    ],
  );

  useEffect(() => core.transport.onMenuAction(handleMenuAction), [core, handleMenuAction]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Prevent accidental WebView2 / browser page reloads on Windows & Linux.
      if (
        platform !== 'macos' &&
        (event.key === 'F5' ||
          (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'r'))
      ) {
        event.preventDefault();
        return;
      }
      const matched = matchShortcutEvent(event, platform);
      if (matched) {
        event.preventDefault();
        handleMenuAction(matched);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleMenuAction, platform]);

  return { toolbarRefreshAction };
}
