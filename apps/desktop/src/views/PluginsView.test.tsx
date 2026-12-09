import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n';
import type { PluginRegistryEntry, RegistryFetchResponse } from '../lib/pluginHost';
import type { BuiltInClientPackDTO, InstalledPluginDTO } from '../rpc/types';
import { isNewerSemVer, PluginsView, type PluginsViewProps } from './PluginsView';

function makeBuiltInClients(): BuiltInClientPackDTO[] {
  return [
    {
      id: 'codex',
      name: 'Codex',
      symbolName: 'cpu',
      accentToken: 'codex',
      description: 'OpenAI Codex CLI 与桌面端的聊天会话、临时产物、渲染缓存与日志',
      protectedSummary: '已锁定保护 auth.json、config.toml',
      enabled: true,
      ruleCount: 2,
      hasUninstall: true,
      tempSignatures: ['codex-*', 'com.openai.codex'],
      rules: [
        {
          id: 'codex-cli-cache',
          displayName: 'Codex CLI 缓存',
          category: 'cache',
          path: '~/.codex/cache',
          recommendation: 'recommended',
        },
        {
          id: 'codex-sessions',
          displayName: '聊天会话记录',
          category: 'sessions',
          path: '~/.codex/sessions',
          recommendation: 'reviewSuggested',
        },
      ],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      symbolName: 'cursorarrow.rays',
      accentToken: 'cursor',
      description: 'Cursor AI IDE 缓存与日志',
      protectedSummary: '已保护登录状态与扩展',
      enabled: false,
      ruleCount: 1,
      hasUninstall: true,
      tempSignatures: ['cursor-*'],
      rules: [
        {
          id: 'cursor-cache',
          displayName: '应用网络缓存 (Cache)',
          category: 'cache',
          path: '~/Library/Application Support/Cursor/Cache',
          recommendation: 'recommended',
        },
      ],
    },
  ];
}

function makeInstalledPlugins(): InstalledPluginDTO[] {
  return [
    {
      id: 'acme-ai',
      kind: 'client',
      version: '1.2.0',
      name: 'Acme AI',
      author: 'Acme Labs',
      description: 'Acme AI 客户端缓存与会话清理',
      enabled: true,
      status: 'active',
      trustTier: 'officialRegistry',
      tampered: false,
      ruleCount: 3,
      droppedRules: [],
      hasUninstall: true,
      uninstallActive: true,
      locales: {
        en: {
          name: 'Acme AI',
          description: 'Acme AI caches and chat sessions',
          rules: {},
          installEntries: {},
        },
      },
    },
    {
      id: 'tampered-pack',
      kind: 'client',
      version: '0.9.0',
      name: 'Tampered Pack',
      author: 'Community',
      description: '被篡改的官方包',
      enabled: true,
      status: 'active',
      trustTier: 'localUnverified',
      tampered: true,
      ruleCount: 1,
      droppedRules: [
        {
          ruleId: 'bad-path-rule',
          path: '~/Documents/Secrets',
          reason: '规则路径不合法或不适用于当前平台：~/Documents/Secrets',
          reasonMessage: {
            key: 'plugin.rule.dropped.invalidPath',
            params: { path: '~/Documents/Secrets' },
          },
        },
      ],
      hasUninstall: true,
      uninstallActive: false,
      locales: {},
    },
    {
      id: 'cursor-extra',
      kind: 'extension',
      extendsClientId: 'cursor',
      version: '1.0.0',
      name: 'Cursor 额外规则',
      author: 'Dev Team',
      description: '补充 Cursor 扩展缓存规则',
      enabled: false,
      status: 'error',
      trustTier: 'localUnverified',
      tampered: false,
      ruleCount: 0,
      droppedRules: [],
      hasUninstall: false,
      uninstallActive: false,
      locales: {
        en: {
          name: 'Cursor Extra Rules',
          description: 'Extra Cursor cache cleanup rules',
          rules: {},
          installEntries: {},
        },
      },
      errorReason: 'manifest.json 格式或字段无效',
      errorMessage: { key: 'plugin.error.invalidManifest' },
    },
  ];
}

function makeRegistryResponse(overrides: Partial<RegistryFetchResponse> = {}): RegistryFetchResponse {
  const plugins: PluginRegistryEntry[] = [
    {
      id: 'acme-ai',
      kind: 'client',
      version: '1.10.0',
      minCoreVersion: '2.0.0',
      name: 'Acme AI',
      author: 'Acme Labs',
      description: 'Acme AI 客户端缓存与会话清理',
      descriptionEn: 'Clean caches and sessions for Acme AI',
      platforms: ['macos', 'linux'],
      hasUninstall: true,
      files: {
        'manifest.json': { sha256: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000', bytes: 1024 },
        'logo.png': { sha256: '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff', bytes: 2048 },
      },
    },
    {
      id: 'nova-code',
      kind: 'client',
      version: '2.1.0',
      minCoreVersion: '2.0.0',
      name: 'Nova Code',
      author: 'Nova Studio',
      description: 'Nova Code 编辑器日志与临时文件清理',
      descriptionEn: 'Clean Nova Code editor logs and temp files',
      platforms: ['windows'],
      hasUninstall: true,
      files: {
        'manifest.json': { sha256: 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234', bytes: 1536 },
      },
    },
    {
      id: 'claude-extra',
      kind: 'extension',
      extendsClientId: 'claude',
      version: '1.0.0',
      minCoreVersion: '2.0.0',
      name: 'Claude Extra Pack',
      author: 'Helper Org',
      description: '扩展 Claude 调试日志路径',
      descriptionEn: 'Extra Claude debug log paths',
      platforms: ['macos', 'windows', 'linux'],
      hasUninstall: false,
      files: {
        'manifest.json': { sha256: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', bytes: 800 },
      },
    },
  ];
  return {
    registry: {
      registryVersion: '1.0',
      generatedAt: '2026-12-01T10:00:00Z',
      baseUrl: 'https://example.invalid/plugins',
      plugins,
    },
    fromCache: false,
    ...overrides,
  };
}

function renderPluginsView(
  overrides: Partial<PluginsViewProps> = {},
  locale: 'zh-CN' | 'en' = 'zh-CN'
) {
  const props: PluginsViewProps = {
    visible: true,
    effectiveTheme: 'light',
    hostPlatform: 'macos',
    plugins: makeInstalledPlugins(),
    loadingPlugins: false,
    registryResponse: makeRegistryResponse(),
    loadingRegistry: false,
    registryError: null,
    busyPluginId: null,
    onToggleEnabled: vi.fn().mockResolvedValue(undefined),
    onReloadPlugins: vi.fn().mockResolvedValue(undefined),
    onRefreshRegistry: vi.fn().mockResolvedValue(undefined),
    onInstallFromRegistry: vi.fn().mockResolvedValue(undefined),
    onImportLocal: vi.fn().mockResolvedValue(undefined),
    onRemovePlugin: vi.fn().mockResolvedValue(undefined),
    onRequestRescan: vi.fn(),
    ...overrides,
  };

  const result = render(
    <LocaleProvider
      initialPreference={locale}
      systemLanguages={() => (locale === 'en' ? ['en-US'] : ['zh-CN'])}
    >
      <PluginsView {...props} />
    </LocaleProvider>
  );

  return { ...result, props };
}

describe('PluginsView', () => {
  it('renders nothing when visible is false', () => {
    const { container } = renderPluginsView({ visible: false });
    expect(container.firstChild).toBeNull();
  });

  it('filters installed entries by what they support and restores the full list', async () => {
    const plugins = makeInstalledPlugins();
    plugins.push({ ...plugins[0], id: 'cline', name: 'Cline', locales: {} });
    const { props } = renderPluginsView({ plugins });
    const filter = within(screen.getByRole('group', { name: '按类型筛选' }));
    const all = filter.getByRole('button', { name: /^全部\s*4$/, pressed: true });
    const clients = filter.getByRole('button', { name: /^客户端\s*2$/ });
    const extensions = filter.getByRole('button', { name: /^插件\s*2$/ });

    expect(screen.getAllByRole('article')).toHaveLength(4);

    fireEvent.click(clients);
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getByTestId('plugin-card-acme-ai')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-card-cline')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plugin-toggle-acme-ai'));
    await waitFor(() => expect(props.onToggleEnabled).toHaveBeenCalledWith('acme-ai', false));

    fireEvent.click(extensions);
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(within(screen.getByTestId('plugin-card-cline')).getByText('IDE 插件')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-card-acme-ai')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plugin-details-btn-cursor-extra'));
    expect(screen.getByTestId('plugin-details-panel-cursor-extra')).toBeInTheDocument();

    fireEvent.click(all);
    expect(screen.getAllByRole('article')).toHaveLength(4);
  });

  it('filters built-in IDE plugins together with the built-in search', async () => {
    const builtInClients = makeBuiltInClients();
    builtInClients.push({ ...builtInClients[0], id: 'lingma', name: '通义灵码', tempSignatures: [] });
    const { props } = renderPluginsView({ builtInClients });
    fireEvent.click(screen.getByTestId('plugins-tab-builtin'));
    const filter = within(screen.getByRole('group', { name: '按类型筛选' }));
    const search = screen.getByTestId('plugins-builtin-search-input');

    expect(filter.getByRole('button', { name: /^全部\s*3$/ })).toBeInTheDocument();
    expect(filter.getByRole('button', { name: /^客户端\s*2$/ })).toBeInTheDocument();
    fireEvent.click(filter.getByRole('button', { name: /^插件\s*1$/ }));
    expect(screen.getByTestId('builtin-card-lingma')).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-card-codex')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('builtin-toggle-lingma'));
    await waitFor(() => expect(props.onToggleEnabled).toHaveBeenCalledWith('lingma', false));

    fireEvent.change(search, { target: { value: 'cursor' } });
    expect(filter.getByRole('button', { name: /^全部\s*1$/ })).toBeInTheDocument();
    expect(filter.getByRole('button', { name: /^客户端\s*1$/ })).toBeInTheDocument();
    expect(filter.getByRole('button', { name: /^插件\s*0$/ })).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-card-cursor')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('plugins-empty-builtin')).getByRole('button', { name: '清除筛选' }));
    expect(filter.getByRole('button', { name: /^全部\s*3$/, pressed: true })).toBeInTheDocument();
    expect(search).toHaveValue('');
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });

  it('combines the shared category filter with registry search and keeps matching entries installable', async () => {
    const registryResponse = makeRegistryResponse();
    const rooCode = { ...registryResponse.registry.plugins[0], id: 'roo-code', name: 'Roo Code' };
    const { props } = renderPluginsView({
      registryResponse: {
        ...registryResponse,
        registry: { ...registryResponse.registry, plugins: [...registryResponse.registry.plugins, rooCode] },
      },
    }, 'en');
    const filter = within(screen.getByRole('group', { name: 'Filter by type' }));
    fireEvent.click(filter.getByRole('button', { name: /^Plugins\s*1$/ }));
    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    expect(filter.getByRole('button', { name: /^All\s*4$/ })).toBeInTheDocument();
    expect(filter.getByRole('button', { name: /^Clients\s*2$/ })).toBeInTheDocument();
    expect(filter.getByRole('button', { name: /^Plugins\s*2$/, pressed: true })).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getByTestId('registry-card-roo-code')).toBeInTheDocument();

    const search = screen.getByTestId('plugins-search-input');
    fireEvent.change(search, { target: { value: 'Claude' } });
    expect(filter.getByRole('button', { name: /^All\s*1$/ })).toBeInTheDocument();
    expect(filter.getByRole('button', { name: /^Clients\s*0$/ })).toBeInTheDocument();
    expect(filter.getByRole('button', { name: /^Plugins\s*1$/, pressed: true })).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('registry-action-btn-claude-extra'));
    fireEvent.click(within(screen.getByTestId('plugin-install-modal')).getByTestId('plugin-install-confirm-btn'));
    await waitFor(() => {
      expect(props.onInstallFromRegistry).toHaveBeenCalledWith(expect.objectContaining({ id: 'claude-extra' }));
    });

    fireEvent.click(filter.getByRole('button', { name: /^Clients\s*0$/ }));
    expect(screen.getByTestId('plugins-empty-search')).toBeInTheDocument();
    fireEvent.click(filter.getByRole('button', { name: /^All\s*1$/ }));
    expect(search).toHaveValue('Claude');
    expect(screen.getByTestId('registry-card-claude-extra')).toBeInTheDocument();
  });

  it('renders installed plugins with trust, tampered, status, uninstall, and SemVer update badges', () => {
    renderPluginsView();

    const acmeCard = screen.getByTestId('plugin-card-acme-ai');
    expect(within(acmeCard).getByText('Acme AI')).toBeInTheDocument();
    expect(within(acmeCard).getByTestId('plugin-trust-acme-ai')).toHaveTextContent('官方认证');
    expect(within(acmeCard).getByTestId('plugin-status-acme-ai')).toHaveTextContent('已启用');
    expect(within(acmeCard).getByText('支持卸载')).toBeInTheDocument();
    // 1.10.0 > 1.2.0 under strict SemVer
    expect(within(acmeCard).getByTestId('plugin-update-btn-acme-ai')).toBeInTheDocument();

    const tamperedCard = screen.getByTestId('plugin-card-tampered-pack');
    expect(within(tamperedCard).getByTestId('plugin-trust-tampered-pack')).toHaveTextContent('校验异常（已降级）');
    expect(within(tamperedCard).getByTestId('plugin-tampered-banner-tampered-pack')).toHaveTextContent(
      '检测到官方插件文件被修改'
    );
    expect(within(tamperedCard).getByText('卸载规则已禁用')).toBeInTheDocument();

    const errorCard = screen.getByTestId('plugin-card-cursor-extra');
    expect(within(errorCard).getByTestId('plugin-status-cursor-extra')).toHaveTextContent('加载失败');
    expect(within(errorCard).getByText('规则扩展')).toBeInTheDocument();
    expect(within(errorCard).getByText('扩展：cursor')).toBeInTheDocument();
  });

  it('does not offer Update when installed official plugin version is greater than or equal to registry version', () => {
    const installed = makeInstalledPlugins();
    installed[0] = { ...installed[0], version: '1.10.0' };
    renderPluginsView({ plugins: installed });
    expect(screen.queryByTestId('plugin-update-btn-acme-ai')).not.toBeInTheDocument();
  });

  it('toggles enable/disable and shows a non-blocking rescan hint', async () => {
    const { props } = renderPluginsView();

    fireEvent.click(screen.getByTestId('plugin-toggle-acme-ai'));
    await waitFor(() => {
      expect(props.onToggleEnabled).toHaveBeenCalledWith('acme-ai', false);
    });

    const hint = await screen.findByTestId('plugins-rescan-hint');
    expect(hint).toHaveTextContent('插件变更已保存');
    fireEvent.click(within(hint).getByRole('button', { name: '重新扫描' }));
    expect(props.onRequestRescan).toHaveBeenCalledTimes(1);
  });

  it('expands diagnostics to show localized error messages and dropped rules', () => {
    renderPluginsView({}, 'en');

    // Expand dropped rules on tampered-pack
    fireEvent.click(screen.getByTestId('plugin-details-btn-tampered-pack'));
    const droppedPanel = screen.getByTestId('plugin-details-panel-tampered-pack');
    expect(droppedPanel).toHaveTextContent('Filtered Rules (1)');
    expect(droppedPanel).toHaveTextContent('bad-path-rule');
    expect(droppedPanel).toHaveTextContent('~/Documents/Secrets');
    expect(droppedPanel).toHaveTextContent('Rule path is invalid or unsupported on this platform');

    // Expand error details on cursor-extra
    fireEvent.click(screen.getByTestId('plugin-details-btn-cursor-extra'));
    const errorPanel = screen.getByTestId('plugin-details-panel-cursor-extra');
    expect(errorPanel).toHaveTextContent('manifest.json is malformed or contains invalid fields');
  });

  it('requires confirmation before removing an installed plugin', async () => {
    const { props } = renderPluginsView();

    fireEvent.click(screen.getByTestId('plugin-remove-btn-acme-ai'));
    const modal = await screen.findByTestId('plugin-remove-modal');
    expect(modal).toHaveTextContent('Acme AI');

    // Cancel first
    fireEvent.click(screen.getByTestId('plugin-remove-cancel-btn'));
    expect(props.onRemovePlugin).not.toHaveBeenCalled();

    // Open again and confirm
    fireEvent.click(screen.getByTestId('plugin-remove-btn-acme-ai'));
    await screen.findByTestId('plugin-remove-modal');
    fireEvent.click(screen.getByTestId('plugin-remove-confirm-btn'));

    await waitFor(() => {
      expect(props.onRemovePlugin).toHaveBeenCalledWith('acme-ai');
    });
  });

  it('wires local import (directory and file) actions', async () => {
    const { props } = renderPluginsView();

    fireEvent.click(screen.getByTestId('plugins-import-dir-btn'));
    await waitFor(() => expect(props.onImportLocal).toHaveBeenCalledWith('directory'));

    fireEvent.click(screen.getByTestId('plugins-import-file-btn'));
    await waitFor(() => expect(props.onImportLocal).toHaveBeenCalledWith('file'));
  });

  it('filters Community Registry entries by search query and shows OS compatibility and offline cache banner', async () => {
    const { props } = renderPluginsView({
      hostPlatform: 'macos',
      registryResponse: makeRegistryResponse({
        fromCache: true,
        cachedAt: '2026-12-01T09:30:00Z',
      }),
    });

    fireEvent.click(screen.getByTestId('plugins-tab-community'));

    // Offline cache banner + refresh
    const offlineBanner = screen.getByTestId('plugins-offline-banner');
    expect(offlineBanner).toHaveTextContent('无法连接插件市场');
    fireEvent.click(screen.getByTestId('plugins-refresh-registry-btn'));
    await waitFor(() => expect(props.onRefreshRegistry).toHaveBeenCalledWith(true));

    // OS compatibility badges
    expect(screen.getByTestId('registry-os-badge-acme-ai')).toHaveTextContent('支持当前系统');
    expect(screen.getByTestId('registry-os-badge-nova-code')).toHaveTextContent('不支持当前系统');

    // Search by author
    const searchInput = screen.getByTestId('plugins-search-input');
    fireEvent.change(searchInput, { target: { value: 'Nova Studio' } });
    expect(screen.getByTestId('registry-card-nova-code')).toBeInTheDocument();
    expect(screen.queryByTestId('registry-card-acme-ai')).not.toBeInTheDocument();
    expect(screen.queryByTestId('registry-card-claude-extra')).not.toBeInTheDocument();

    // Search with no match
    fireEvent.change(searchInput, { target: { value: 'non-existent-xyz' } });
    expect(screen.getByText('没有匹配的插件')).toBeInTheDocument();
  });

  it('shows concise install confirmation modal with uninstall warning without exposing raw SHA-256 digests', async () => {
    const { props } = renderPluginsView();

    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    fireEvent.click(screen.getByTestId('registry-action-btn-nova-code'));

    const modal = await screen.findByTestId('plugin-install-modal');
    expect(modal).toHaveTextContent('Nova Code');
    expect(modal).toHaveTextContent('v2.1.0');
    expect(modal).toHaveTextContent('官方认证');
    expect(modal).not.toHaveTextContent('SHA-256');
    expect(modal).not.toHaveTextContent('abcd1234');
    expect(modal).not.toHaveTextContent('manifest.json');
    expect(within(modal).getByTestId('plugin-install-uninstall-warning')).toHaveTextContent('此插件包含卸载规则');

    // Confirm triggers install
    fireEvent.click(screen.getByTestId('plugin-install-confirm-btn'));
    await waitFor(() => {
      expect(props.onInstallFromRegistry).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'nova-code', version: '2.1.0' })
      );
    });
  });

  it('renders English descriptions from descriptionEn on Community Registry tab', () => {
    renderPluginsView({}, 'en');
    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    expect(screen.getByText('Clean Nova Code editor logs and temp files')).toBeInTheDocument();
    expect(screen.getByTestId('registry-os-badge-acme-ai')).toHaveTextContent('Compatible with this OS');
    expect(screen.getByTestId('registry-os-badge-nova-code')).toHaveTextContent('Unsupported on this OS');
  });

  it('shows localized registry error banner with working retry button', async () => {
    const { props } = renderPluginsView(
      {
        registryResponse: null,
        registryError: { code: 'host.plugins.registryFetchFailed', params: { detail: 'timeout' }, message: 'timeout' },
      },
      'en'
    );
    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    const banner = screen.getByTestId('plugins-registry-error');
    expect(banner).toHaveTextContent('Failed to fetch plugin registry: timeout');
    fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(props.onRefreshRegistry).toHaveBeenCalledWith(true));
  });

  it('disables all card mutation buttons across sibling cards while any plugin mutation is busy', () => {
    renderPluginsView({ busyPluginId: 'acme-ai' });

    // Installed tab: target card AND sibling cards have mutation actions disabled
    expect(screen.getByTestId('plugin-update-btn-acme-ai')).toBeDisabled();
    expect(screen.getByTestId('plugin-toggle-acme-ai')).toBeDisabled();
    expect(screen.getByTestId('plugin-remove-btn-acme-ai')).toBeDisabled();
    expect(screen.getByTestId('plugin-toggle-tampered-pack')).toBeDisabled();
    expect(screen.getByTestId('plugin-remove-btn-tampered-pack')).toBeDisabled();
    expect(screen.getByTestId('plugin-toggle-cursor-extra')).toBeDisabled();
    expect(screen.getByTestId('plugin-remove-btn-cursor-extra')).toBeDisabled();
    // Non-mutating details toggle remains enabled
    expect(screen.getByTestId('plugin-details-btn-tampered-pack')).toBeEnabled();

    // Community Registry tab: all install/update action buttons disabled
    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    expect(screen.getByTestId('registry-action-btn-acme-ai')).toBeDisabled();
    expect(screen.getByTestId('registry-action-btn-nova-code')).toBeDisabled();
    expect(screen.getByTestId('registry-action-btn-claude-extra')).toBeDisabled();
  });

  it('renders pre-install registry PNG logos and extension logos in both installed and community tabs', () => {
    const novaLightPng = 'data:image/png;base64,bm92YWxpZ2h0';
    const novaDarkPng = 'data:image/png;base64,bm92YWRhcms=';
    const extPng = 'data:image/png;base64,ZXh0bG9nbw==';
    const installed = makeInstalledPlugins();
    installed[2] = { ...installed[2], logoDataUrl: extPng };

    renderPluginsView({
      effectiveTheme: 'dark',
      plugins: installed,
      registryResponse: makeRegistryResponse({
        pluginIcons: {
          'nova-code': {
            logoLightDataUrl: novaLightPng,
            logoDarkDataUrl: novaDarkPng,
          },
          'claude-extra': {
            logoDataUrl: extPng,
          },
        },
      }),
    });

    // Installed extension plugin renders its custom PNG logo
    const installedExtCard = screen.getByTestId('plugin-card-cursor-extra');
    const installedExtImg = installedExtCard.querySelector('img');
    expect(installedExtImg).not.toBeNull();
    expect(installedExtImg).toHaveAttribute('src', extPng);

    // Community Registry tab renders themed PNG logo for uninstalled client & extension plugins
    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    const novaCard = screen.getByTestId('registry-card-nova-code');
    const novaImg = novaCard.querySelector('img');
    expect(novaImg).not.toBeNull();
    expect(novaImg).toHaveAttribute('src', novaDarkPng);

    const extRegistryCard = screen.getByTestId('registry-card-claude-extra');
    const extRegistryImg = extRegistryCard.querySelector('img');
    expect(extRegistryImg).not.toBeNull();
    expect(extRegistryImg).toHaveAttribute('src', extPng);
  });

  it('rejects non-PNG preview icon URLs and falls back to accentColor tint for uninstalled registry plugins', () => {
    const response = makeRegistryResponse({
      pluginIcons: {
        'nova-code': {
          logoDataUrl: 'https://evil.example/logo.png',
        },
      },
    });
    const pluginsWithAccent = response.registry.plugins.map((entry) =>
      entry.id === 'nova-code' ? { ...entry, accentColor: '#9075FA' } : entry
    );

    renderPluginsView({
      registryResponse: {
        ...response,
        registry: { ...response.registry, plugins: pluginsWithAccent },
      },
    });

    fireEvent.click(screen.getByTestId('plugins-tab-community'));
    const novaCard = screen.getByTestId('registry-card-nova-code');
    expect(novaCard.querySelector('img')).toBeNull();
    const fallbackIcon = novaCard.querySelector('span[style*="#9075FA"], span[style*="rgb(144, 117, 250)"]');
    expect(fallbackIcon).not.toBeNull();
  });

  it('lists, searches, toggles, and expands details for built-in client packs', async () => {
    const { props } = renderPluginsView({ builtInClients: makeBuiltInClients() });

    fireEvent.click(screen.getByTestId('plugins-tab-builtin'));
    expect(screen.getByTestId('plugins-tab-builtin')).not.toHaveTextContent('2');
    expect(screen.getByTestId('plugins-builtin-summary')).toHaveTextContent('已停用 1 款内置客户端');
    expect(screen.getByTestId('plugins-builtin-summary')).not.toHaveTextContent('2');
    expect(screen.getByTestId('builtin-card-codex')).toBeInTheDocument();
    expect(screen.getByTestId('builtin-card-cursor')).toBeInTheDocument();
    expect(screen.getByTestId('builtin-status-codex')).toHaveTextContent('已启用');
    expect(screen.getByTestId('builtin-status-cursor')).toHaveTextContent('已停用');

    // Expand details drawer for codex
    fireEvent.click(screen.getByTestId('builtin-details-btn-codex'));
    const details = screen.getByTestId('builtin-details-panel-codex');
    expect(details).toHaveTextContent('codex-*');
    expect(details).toHaveTextContent('~/.codex/cache');
    expect(details).toHaveTextContent('已锁定保护 auth.json');

    // Toggle codex off and verify callback + rescan hint
    fireEvent.click(screen.getByTestId('builtin-toggle-codex'));
    await waitFor(() => {
      expect(props.onToggleEnabled).toHaveBeenCalledWith('codex', false);
    });
    expect(screen.getByTestId('plugins-rescan-hint')).toBeInTheDocument();

    // Search filters by client name/signature
    fireEvent.change(screen.getByTestId('plugins-builtin-search-input'), {
      target: { value: 'cursor' },
    });
    expect(screen.queryByTestId('builtin-card-codex')).not.toBeInTheDocument();
    expect(screen.getByTestId('builtin-card-cursor')).toBeInTheDocument();
  });
});

describe('isNewerSemVer', () => {
  it('compares numeric segments and prerelease precedence strictly', () => {
    expect(isNewerSemVer('1.10.0', '1.2.0')).toBe(true);
    expect(isNewerSemVer('1.2.0', '1.10.0')).toBe(false);
    expect(isNewerSemVer('1.0.0', '1.0.0')).toBe(false);
    expect(isNewerSemVer('1.0.0', '1.0.0-beta.1')).toBe(true);
    expect(isNewerSemVer('1.0.0-beta.1', '1.0.0')).toBe(false);
    expect(isNewerSemVer('1.0.0-beta.10', '1.0.0-beta.2')).toBe(true);
    expect(isNewerSemVer('invalid', '1.0.0')).toBe(false);
    expect(isNewerSemVer('1.0.0', 'invalid')).toBe(false);
  });
});
