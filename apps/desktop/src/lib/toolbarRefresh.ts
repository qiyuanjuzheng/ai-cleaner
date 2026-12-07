import type { AppSelection } from '../appExtensions';
import type { MessageKey, Translator } from '../i18n';
import type { PlatformKind } from '../rpc/types';
import { formatShortcut } from './shortcuts';

export interface ToolbarRefreshAction {
  label: string;
  title: string;
  isRefreshing: boolean;
  disabled: boolean;
  onRefresh: () => void;
}

export interface ResolveToolbarRefreshParams {
  selection: AppSelection;
  hasScanResults: boolean;
  isScanning: boolean;
  isCleaning: boolean;
  isUpdating: boolean;
  loadingDevCache: boolean;
  loadingInventory: boolean;
  loadingPlugins: boolean;
  platform: PlatformKind;
  t: Translator<MessageKey>['t'];
  onStartScan: () => void;
  onRefreshDevCache: () => void;
  onRefreshInventory: () => void;
  onReloadPlugins: () => void;
}

export function resolveToolbarRefresh(
  params: ResolveToolbarRefreshParams,
): ToolbarRefreshAction | null {
  const {
    selection,
    hasScanResults,
    isScanning,
    isCleaning,
    isUpdating,
    loadingDevCache,
    loadingInventory,
    loadingPlugins,
    platform,
    t,
    onStartScan,
    onRefreshDevCache,
    onRefreshInventory,
    onReloadPlugins,
  } = params;

  switch (selection.kind) {
    case 'allClients':
    case 'client':
    case 'clientProjects':
    case 'projectSpace':
    case 'worktrees': {
      if (!hasScanResults) return null;
      return {
        label: t('toolbar.rescan'),
        title: t('toolbar.rescanWithShortcut', { shortcut: formatShortcut(platform, 'R') }),
        isRefreshing: isScanning,
        disabled: isScanning || isCleaning || isUpdating,
        onRefresh: onStartScan,
      };
    }
    case 'devCache': {
      const label = t('toolbar.refreshDevCache');
      return {
        label,
        title: label,
        isRefreshing: loadingDevCache,
        disabled: loadingDevCache || isUpdating,
        onRefresh: onRefreshDevCache,
      };
    }
    case 'inventory': {
      const label = t('toolbar.refreshInventory');
      return {
        label,
        title: label,
        isRefreshing: loadingInventory,
        disabled: loadingInventory || isUpdating,
        onRefresh: onRefreshInventory,
      };
    }
    case 'plugins': {
      const label = t('toolbar.reloadPlugins');
      return {
        label,
        title: label,
        isRefreshing: loadingPlugins,
        disabled: loadingPlugins || isUpdating,
        onRefresh: onReloadPlugins,
      };
    }
    case 'history':
    case 'excluded':
    case 'extension':
      return null;
  }
}
