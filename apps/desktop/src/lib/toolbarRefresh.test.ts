import { describe, expect, it, vi } from 'vitest';
import { createTranslator, MESSAGE_CATALOGS } from '../i18n';
import { resolveToolbarRefresh, type ResolveToolbarRefreshParams } from './toolbarRefresh';

function makeParams(overrides: Partial<ResolveToolbarRefreshParams> = {}): ResolveToolbarRefreshParams {
  const translator = createTranslator('zh-CN', MESSAGE_CATALOGS['zh-CN']);
  return {
    selection: { kind: 'allClients' },
    hasScanResults: true,
    isScanning: false,
    isCleaning: false,
    isUpdating: false,
    loadingDevCache: false,
    loadingInventory: false,
    loadingPlugins: false,
    platform: 'macos',
    t: translator.t,
    onStartScan: vi.fn(),
    onRefreshDevCache: vi.fn(),
    onRefreshInventory: vi.fn(),
    onReloadPlugins: vi.fn(),
    ...overrides,
  };
}

describe('resolveToolbarRefresh', () => {
  it('hides refresh on main scan views before first scan completes', () => {
    expect(resolveToolbarRefresh(makeParams({ selection: { kind: 'allClients' }, hasScanResults: false }))).toBeNull();
    expect(resolveToolbarRefresh(makeParams({ selection: { kind: 'projectSpace' }, hasScanResults: false }))).toBeNull();
    expect(resolveToolbarRefresh(makeParams({ selection: { kind: 'worktrees' }, hasScanResults: false }))).toBeNull();
  });

  it('triggers main scan on allClients, client, projectSpace, and worktrees when scan results exist', () => {
    const onStartScan = vi.fn();
    for (const selection of [
      { kind: 'allClients' as const },
      { kind: 'client' as const, clientId: 'claude' },
      { kind: 'projectSpace' as const },
      { kind: 'worktrees' as const },
    ]) {
      const action = resolveToolbarRefresh(makeParams({ selection, onStartScan }));
      expect(action).not.toBeNull();
      expect(action?.label).toBe('重新扫描');
      expect(action?.title).toContain('⌘R');
      expect(action?.disabled).toBe(false);
      action?.onRefresh();
    }
    expect(onStartScan).toHaveBeenCalledTimes(4);
  });

  it('disables main scan refresh while scanning, cleaning, or updating', () => {
    expect(resolveToolbarRefresh(makeParams({ isScanning: true }))).toMatchObject({
      isRefreshing: true,
      disabled: true,
    });
    expect(resolveToolbarRefresh(makeParams({ isCleaning: true }))).toMatchObject({
      isRefreshing: false,
      disabled: true,
    });
    expect(resolveToolbarRefresh(makeParams({ isUpdating: true }))).toMatchObject({
      isRefreshing: false,
      disabled: true,
    });
  });

  it('routes devCache, inventory, and plugins to their own refresh handlers even without a main scan', () => {
    const onRefreshDevCache = vi.fn();
    const devAction = resolveToolbarRefresh(
      makeParams({
        selection: { kind: 'devCache' },
        hasScanResults: false,
        loadingDevCache: true,
        onRefreshDevCache,
      }),
    );
    expect(devAction).toMatchObject({
      label: '重新扫描开发工具缓存',
      isRefreshing: true,
      disabled: true,
    });
    devAction?.onRefresh();
    expect(onRefreshDevCache).toHaveBeenCalledTimes(1);

    const onRefreshInventory = vi.fn();
    const invAction = resolveToolbarRefresh(
      makeParams({
        selection: { kind: 'inventory' },
        hasScanResults: false,
        onRefreshInventory,
      }),
    );
    expect(invAction).toMatchObject({
      label: '刷新 Skills & MCP',
      isRefreshing: false,
      disabled: false,
    });
    invAction?.onRefresh();
    expect(onRefreshInventory).toHaveBeenCalledTimes(1);

    const onReloadPlugins = vi.fn();
    const pluginAction = resolveToolbarRefresh(
      makeParams({
        selection: { kind: 'plugins' },
        hasScanResults: false,
        onReloadPlugins,
      }),
    );
    expect(pluginAction).toMatchObject({
      label: '重新加载插件',
      isRefreshing: false,
      disabled: false,
    });
    pluginAction?.onRefresh();
    expect(onReloadPlugins).toHaveBeenCalledTimes(1);
  });

  it('hides refresh on history, excluded, and extension views', () => {
    expect(resolveToolbarRefresh(makeParams({ selection: { kind: 'history' } }))).toBeNull();
    expect(resolveToolbarRefresh(makeParams({ selection: { kind: 'excluded' } }))).toBeNull();
    expect(resolveToolbarRefresh(makeParams({ selection: { kind: 'extension', pageId: 'ext-1' } }))).toBeNull();
  });
});
