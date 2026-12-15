import { afterEach, describe, expect, it } from 'vitest';
import { CoreRpcError } from '../rpc/client';
import type { CleanableItemDTO, InstalledPluginDTO, ResolvedLocale } from '../rpc/types';
import { abbreviatePath, fileManagerName } from '../lib/format';
import {
  localizeClientName,
  localizeDevCacheStatusReason,
  localizeDevCacheSubLabel,
  localizeError,
  localizeFailureReason,
  localizeItem,
  localizeMCPStatus,
  localizeMCPStatusReason,
  localizeProfileDescription,
  localizeProfileProtectedSummary,
  localizeRejectedInventorySourceReason,
  localizeUninstallEntryName,
  setPluginLocaleCatalog,
} from './dtoLocalizers';
import { en } from './messages/en';
import { ja as jaCatalog } from './messages/ja';
import { zhCN } from './messages/zh-CN';
import { EN_RULE_COPY } from './rules.en.generated';
import { JA_INSTALL_ENTRY_NAMES, JA_RULE_COPY } from './rules.ja.generated';
import { buildLocalizedSearchHints } from './searchHints';
import { createTranslator, type MessageCatalog } from './translator';
import type { MessageKey } from './messages/zh-CN';

describe('dtoLocalizers & searchHints', () => {
  const tEn = createTranslator('en', en);

  const sampleItem: CleanableItemDTO = {
    id: 'cursor::/Users/me/Library/Application Support/Cursor/Cache',
    clientId: 'cursor',
    clientName: 'Cursor',
    ruleId: 'cursor-cache',
    displayName: '应用网络缓存 (Cache)',
    preferredTitle: '应用网络缓存 (Cache)',
    fileName: 'Cache',
    path: '/Users/me/Library/Application Support/Cursor/Cache',
    category: 'cache',
    recommendation: 'recommended',
    safetyNote: '应用静态资源与网络缓存，清理后按需自动重建，不影响登录。',
    requiresIndividualSelection: false,
    bulkSelectable: true,
    selected: false,
    isRecentlyModified: false,
    isSessionArtifact: false,
    isDirectory: true,
    isCustom: false,
    sizeBytes: 1024,
    fileCount: 3,
    modifiedAt: '2026-11-30T00:00:00Z',
  };

  it('localizes built-in rule items using generated English rule catalog', () => {
    const localized = localizeItem(sampleItem, tEn);
    expect(localized.displayName).not.toMatch(/[\u4e00-\u9fff]/);
    expect(localized.preferredTitle).toBe(localized.displayName);
    expect(localized.safetyNote).not.toMatch(/[\u4e00-\u9fff]/);
    expect(localized.clientName).toBe('Cursor');
  });

  it('prefers structured safetyNoteMessage and hardProtectionMessage over static rule copy', () => {
    const localized = localizeItem(
      {
        ...sampleItem,
        category: 'sessions',
        safetyNoteMessage: { key: 'core.session.stale', params: { days: 14 } },
      },
      tEn
    );
    expect(localized.safetyNote).toContain('14 days');
  });

  it('localizes the structured worktree badge when the backend omits the fallback', () => {
    const item = { ...sampleItem, sourceBadgeKey: 'repoWorktree' };
    const tZh = createTranslator('zh-CN', zhCN);

    expect(localizeItem(item, tEn).sourceBadge).toBe('Repo Worktree');
    expect(localizeItem(item, tZh).sourceBadge).toBe('仓库内 Worktree');
  });

  it.each([
    ['core.workspace.repoWorktree', /select this worktree individually/i],
    ['core.workspace.repoUncommittedChanges', /uncommitted changes/i],
    ['core.workspace.repoUnmergedCommits', /commits unreachable from any other local branch or local remote-tracking ref/i],
    ['core.workspace.repoDirtyAndUnmerged', /uncommitted changes and commits unreachable from any other local branch or local remote-tracking ref/i],
    ['core.workspace.repoStatusUnknown', /could not verify the worktree/i],
  ] as const)('localizes repo worktree guidance for %s', (key, warning) => {
    const localized = localizeItem({
      ...sampleItem,
      safetyNote: '清理前请检查选中的工作树。',
      safetyNoteMessage: { key },
    }, tEn);

    expect(localized.safetyNote).toMatch(warning);
    expect(localized.safetyNote).toMatch(/only the selected checkout and its Git worktree registration to Trash/i);
    expect(localized.safetyNote).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it.each([
    ['safety.worktree.nestedRepository', /nested Git repository/i],
    ['safety.worktree.activeGitLock', /active Git lock/i],
  ] as const)('localizes repo worktree cleanup blockers for %s', (key, explanation) => {
    const reason = localizeFailureReason({
      reason: '工作树清理已阻止。',
      reasonMessage: { key },
    }, tEn);

    expect(reason).toMatch(explanation);
    expect(reason).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('localizes uninstall entries and HostError / CoreRpcError payloads', () => {
    expect(localizeUninstallEntryName({ id: 'codex-app', displayName: 'Codex 桌面版' }, 'en')).not.toMatch(
      /[\u4e00-\u9fff]/
    );
    const rpcErr = new CoreRpcError({
      code: -32002,
      message: 'Scan not found',
      data: { name: 'SCAN_NOT_FOUND' },
    });
    expect(localizeError(rpcErr, tEn)).toBe('Scan results have expired. Please rescan.');

    expect(
      localizeError(
        { code: 'host.updater.timeout', message: '检查更新超时，请稍后重试。' },
        tEn
      )
    ).toBe('Update check timed out. Please try again later.');
  });

  it('computes localized search hints in English mode', () => {
    const hints = buildLocalizedSearchHints('cache', 'en', tEn.t);
    expect(hints.matchingRuleIds).toContain('cursor-cache');
    expect(hints.matchingCategories).toContain('cache');

    const recentHints = buildLocalizedSearchHints('recently', 'en', tEn.t);
    expect(recentHints.matchRecentlyModified).toBe(true);
  });
});

describe('plugin locale catalog injection', () => {
  const tEn = createTranslator('en', en);
  const tZh = createTranslator('zh-CN', zhCN);

  afterEach(() => {
    setPluginLocaleCatalog([]);
  });

  const externalClientPlugin: InstalledPluginDTO = {
    id: 'acme-ai',
    kind: 'client',
    version: '1.0.0',
    name: 'Acme 智能助手',
    description: 'Acme 本地缓存与日志清理规则',
    enabled: true,
    status: 'active',
    trustTier: 'officialRegistry',
    tampered: false,
    ruleCount: 1,
    droppedRules: [],
    hasUninstall: true,
    uninstallActive: true,
    locales: {
      en: {
        name: 'Acme AI Assistant',
        description: 'Cleanup rules for Acme AI local caches and logs',
        protectedSummary: 'Keeps Acme account credentials and workspace settings intact',
        rules: {
          'acme-cache': {
            displayName: 'Acme Network Cache',
            explanation: 'Static HTTP cache rebuilt automatically on launch.',
          },
        },
        installEntries: {
          'acme-app': 'Acme AI Desktop App',
        },
      },
      'zh-CN': {
        name: 'Acme 智算客户端',
        description: 'Acme 客户端缓存与运行日志清理',
        protectedSummary: '始终保留 Acme 登录凭据与本地设置',
        rules: {
          'acme-cache': {
            displayName: 'Acme 网络缓存',
            explanation: '静态缓存，启动后自动重建。',
          },
        },
        installEntries: {
          'acme-app': 'Acme AI 桌面应用',
        },
      },
    },
  };

  const extensionPlugin: InstalledPluginDTO = {
    id: 'cursor-extra-rules',
    kind: 'extension',
    extendsClientId: 'cursor',
    version: '1.0.0',
    name: 'Cursor 扩展清理',
    description: '补充 Cursor 额外缓存路径',
    enabled: true,
    status: 'active',
    trustTier: 'localUnverified',
    tampered: false,
    ruleCount: 1,
    droppedRules: [],
    hasUninstall: false,
    uninstallActive: false,
    locales: {
      en: {
        name: 'Cursor Extra Rules',
        description: 'Additional cache rules for Cursor',
        rules: {
          'cursor-extra-wasm': {
            displayName: 'Extra WASM Cache',
            explanation: 'Compiled WebAssembly cache regenerated automatically.',
          },
        },
        installEntries: {},
      },
    },
  };

  const pluginItem: CleanableItemDTO = {
    id: 'acme-ai::/Users/me/Library/Caches/AcmeAI/Cache',
    clientId: 'acme-ai',
    clientName: 'Acme 智能助手',
    ruleId: 'acme-cache',
    displayName: '应用缓存',
    preferredTitle: '应用缓存',
    fileName: 'Cache',
    path: '/Users/me/Library/Caches/AcmeAI/Cache',
    category: 'cache',
    recommendation: 'recommended',
    safetyNote: '应用静态缓存，清理后自动重建。',
    requiresIndividualSelection: false,
    bulkSelectable: true,
    selected: false,
    isRecentlyModified: false,
    isSessionArtifact: false,
    isDirectory: true,
    isCustom: false,
    sizeBytes: 2048,
    fileCount: 4,
    modifiedAt: '2026-12-01T00:00:00Z',
  };

  const extensionItem: CleanableItemDTO = {
    ...pluginItem,
    id: 'cursor::/Users/me/Library/Caches/Cursor/wasm',
    clientId: 'cursor',
    clientName: 'Cursor',
    ruleId: 'cursor-extra-wasm',
    displayName: '额外 WASM 缓存',
    preferredTitle: '额外 WASM 缓存',
    fileName: 'wasm',
    path: '/Users/me/Library/Caches/Cursor/wasm',
    safetyNote: '编译后的 WebAssembly 缓存，清理后可自动重建。',
  };

  it('localizes external client and extension plugin copy in English with zero CJK leaks', () => {
    setPluginLocaleCatalog([externalClientPlugin, extensionPlugin]);

    expect(localizeClientName('acme-ai', 'Acme 智能助手', tEn.t, 'en')).toBe('Acme AI Assistant');
    expect(localizeProfileDescription('acme-ai', 'Acme 本地缓存与日志清理规则', 'en')).toBe(
      'Cleanup rules for Acme AI local caches and logs'
    );
    expect(localizeProfileProtectedSummary('acme-ai', '保留登录凭据', 'en')).toBe(
      'Keeps Acme account credentials and workspace settings intact'
    );

    const localizedClientItem = localizeItem(pluginItem, tEn);
    expect(localizedClientItem.clientName).toBe('Acme AI Assistant');
    expect(localizedClientItem.displayName).toBe('Acme Network Cache');
    expect(localizedClientItem.preferredTitle).toBe('Acme Network Cache');
    expect(localizedClientItem.safetyNote).toBe('Static HTTP cache rebuilt automatically on launch.');
    expect(
      `${localizedClientItem.clientName} ${localizedClientItem.displayName} ${localizedClientItem.preferredTitle} ${localizedClientItem.safetyNote}`
    ).not.toMatch(/[\u4e00-\u9fff]/);

    const localizedExtItem = localizeItem(extensionItem, tEn);
    expect(localizedExtItem.clientName).toBe('Cursor');
    expect(localizedExtItem.displayName).toBe('Extra WASM Cache');
    expect(localizedExtItem.preferredTitle).toBe('Extra WASM Cache');
    expect(localizedExtItem.safetyNote).toBe('Compiled WebAssembly cache regenerated automatically.');
    expect(
      `${localizedExtItem.displayName} ${localizedExtItem.safetyNote}`
    ).not.toMatch(/[\u4e00-\u9fff]/);

    expect(
      localizeUninstallEntryName({ id: 'acme-app', displayName: 'Acme 桌面版' }, 'en')
    ).toBe('Acme AI Desktop App');
    expect(
      localizeUninstallEntryName({ id: 'residue-acme-cache', displayName: '应用缓存' }, 'en')
    ).toBe('Acme Network Cache');
  });

  it('supports zh-CN locale overrides for plugins authored in English', () => {
    setPluginLocaleCatalog([externalClientPlugin]);

    expect(localizeClientName('acme-ai', 'Acme AI', tZh.t, 'zh-CN')).toBe('Acme 智算客户端');
    expect(localizeProfileDescription('acme-ai', 'English description', 'zh-CN')).toBe(
      'Acme 客户端缓存与运行日志清理'
    );
    expect(localizeProfileProtectedSummary('acme-ai', 'English protected', 'zh-CN')).toBe(
      '始终保留 Acme 登录凭据与本地设置'
    );
    const localizedZhItem = localizeItem(
      {
        ...pluginItem,
        clientName: 'Acme AI',
        displayName: 'App Cache',
        preferredTitle: 'App Cache',
        safetyNote: 'Rebuilt automatically.',
      },
      tZh
    );
    expect(localizedZhItem.clientName).toBe('Acme 智算客户端');
    expect(localizedZhItem.displayName).toBe('Acme 网络缓存');
    expect(localizedZhItem.preferredTitle).toBe('Acme 网络缓存');
    expect(localizedZhItem.safetyNote).toBe('静态缓存，启动后自动重建。');
    expect(
      localizeUninstallEntryName({ id: 'acme-app', displayName: 'Acme Desktop' }, 'zh-CN')
    ).toBe('Acme AI 桌面应用');
  });

  it('resets plugin locale overlays cleanly when called with an empty list', () => {
    setPluginLocaleCatalog([externalClientPlugin, extensionPlugin]);
    expect(localizeProfileDescription('acme-ai', '默认中文描述', 'en')).toBe(
      'Cleanup rules for Acme AI local caches and logs'
    );

    setPluginLocaleCatalog([]);

    expect(localizeClientName('acme-ai', 'Acme 智能助手', tEn.t, 'en')).toBe('Acme 智能助手');
    expect(localizeProfileDescription('acme-ai', '默认中文描述', 'en')).toBe('默认中文描述');
    expect(localizeProfileProtectedSummary('acme-ai', '默认保护说明', 'en')).toBe('默认保护说明');
    expect(localizeItem(pluginItem, tEn).displayName).toBe('应用缓存');
    expect(localizeItem(extensionItem, tEn).safetyNote).toBe(
      '编译后的 WebAssembly 缓存，清理后可自动重建。'
    );
    expect(localizeUninstallEntryName({ id: 'acme-app', displayName: 'Acme 桌面版' }, 'en')).toBe(
      'Acme 桌面版'
    );
  });

  it('localizes plugin core errors, dropped rule messages, and host.plugins errors in English', () => {
    const coreKeys = [
      'plugin.error.manifestUnreadable',
      'plugin.error.invalidManifest',
      'plugin.error.unsupportedSchemaVersion',
      'plugin.error.invalidId',
      'plugin.error.directoryMismatch',
      'plugin.error.coreVersionTooOld',
      'plugin.error.idConflictsWithBuiltIn',
      'plugin.error.duplicateId',
      'plugin.error.targetClientMissing',
      'plugin.error.extensionUninstallNotAllowed',
    ] as const;

    for (const key of coreKeys) {
      const msg = tEn.resolveLocalizedMessage({ key }, '中文兜底');
      expect(msg).not.toBe('中文兜底');
      expect(msg).not.toMatch(/[\u4e00-\u9fff]/);
    }

    expect(
      tEn.resolveLocalizedMessage(
        { key: 'plugin.rule.dropped.idCollision', params: { ruleID: 'dup-rule' } },
        '中文兜底'
      )
    ).toContain('dup-rule');
    expect(
      tEn.resolveLocalizedMessage(
        { key: 'plugin.rule.dropped.invalidPath', params: { path: '{home}/../etc' } },
        '中文兜底'
      )
    ).toContain('{home}/../etc');

    const hostErr = localizeError(
      {
        code: 'host.plugins.checksumMismatch',
        params: { file: 'manifest.json' },
        message: '插件文件 manifest.json SHA-256 校验失败',
      },
      tEn
    );
    expect(hostErr).toContain('manifest.json');
    expect(hostErr).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('localizes the shared skills library client ID and all inventory rejected source reasons', () => {
    const tZh = createTranslator('zh-CN', zhCN);
    expect(localizeClientName('agents', 'agents', tZh.t, 'zh-CN')).toBe('共享技能库');
    expect(localizeClientName('agents', 'agents', tEn.t, 'en')).toBe('Shared Skills Library');

    const rejectedCases = [
      { key: 'inventory.source.rejected.invalidStructure', params: { path: 'bad' } },
      {
        key: 'inventory.source.rejected.unsupportedPlaceholder',
        params: { placeholder: 'appData', path: '{appData}/x/skills' },
        mustContain: '{appData}',
      },
      { key: 'inventory.source.rejected.unsafeRelativePath', params: { path: '{home}/../skills' } },
      {
        key: 'inventory.source.rejected.unresolvablePlaceholder',
        params: { placeholder: 'xdgConfig', path: '{xdgConfig}/x/skills' },
        mustContain: '{xdgConfig}',
      },
      { key: 'inventory.source.rejected.invalidSkillsRootDeclaration', params: { path: '{home}/.a/skills' } },
      { key: 'inventory.source.rejected.invalidSkillsRootName', params: { path: '{home}/.a/prompts' } },
      { key: 'inventory.source.rejected.invalidMCPDeclaration', params: { path: '{home}/.a/mcp.json' } },
      { key: 'inventory.source.rejected.blockedFilename', params: { path: '{home}/.a/auth.json' } },
      {
        key: 'inventory.source.rejected.extensionMismatch',
        params: { format: 'toml', path: '{home}/.a/config.json' },
        mustContain: 'toml',
      },
      { key: 'inventory.source.rejected.unsafeLocation', params: { path: '{home}/Desktop/skills' } },
      { key: 'inventory.source.rejected.symlinkOrSpecial', params: { path: '{home}/.a/skills' } },
      { key: 'inventory.source.rejected.notDirectory', params: { path: '{home}/.a/skills' } },
      { key: 'inventory.source.rejected.notRegularFile', params: { path: '{home}/.a/mcp.json' } },
    ] as const;

    for (const tc of rejectedCases) {
      const enReason = localizeRejectedInventorySourceReason(
        {
          reason: '中文兜底原因',
          reasonMessage: { key: tc.key, params: tc.params },
        },
        tEn
      );
      expect(enReason).not.toBe('中文兜底原因');
      expect(enReason).not.toMatch(/[\u4e00-\u9fff]/);
      expect(enReason).toContain(tc.params.path);
      if ('mustContain' in tc) {
        expect(enReason).toContain(tc.mustContain);
      }

      const zhReason = localizeRejectedInventorySourceReason(
        {
          reason: '中文兜底原因',
          reasonMessage: { key: tc.key, params: tc.params },
        },
        tZh
      );
      expect(zhReason).toBe('中文兜底原因');
    }

    expect(localizeMCPStatusReason({}, tEn)).toBeUndefined();
    expect(localizeMCPStatusReason({ statusReason: '已断开' }, tZh)).toBe('已断开');
    expect(localizeMCPStatusReason({ statusReason: 'packageNotCached', command: 'npx' }, tZh)).toBe(
      'npx 缓存中没有此包，首次运行可能需要下载'
    );
    expect(localizeMCPStatusReason({ statusReason: 'packageNotCached', command: 'npx' }, tEn)).toBe(
      'Package not in the npx cache; first run may need to download it'
    );
    expect(localizeMCPStatusReason({ statusReason: 'launcherCacheReady', command: 'uvx' }, tEn)).toBe(
      'uvx cache is ready'
    );
    expect(localizeMCPStatus('broken', tZh)).toBe('可能失效');
    expect(localizeMCPStatus('broken', tEn)).toBe('Possibly Broken');
    expect(localizeMCPStatus('warn', tZh)).toBe('警告');
    expect(localizeMCPStatus('warn', tEn)).toBe('Warning');
  });

  it('localizes all devCache status reasons and sub-labels in zh-CN and en without CJK leakage', () => {
    const tZh = createTranslator('zh-CN', zhCN);

    const reasons = [
      'cliNotFound',
      'processRunning',
      'envPathProtected',
      'unverifiedCacheLayout',
      'projectProtected',
      'snapshotStale',
      'commandTimedOut',
      'commandFailed',
      'trashFailed',
    ] as const;

    for (const reason of reasons) {
      const zhText = localizeDevCacheStatusReason(reason, 'fallback', tZh.t);
      const enText = localizeDevCacheStatusReason(reason, 'fallback', tEn.t);
      expect(zhText).toBeTruthy();
      expect(zhText).not.toBe('fallback');
      expect(enText).toBeTruthy();
      expect(enText).not.toBe('fallback');
      expect(enText).not.toMatch(/[\u4e00-\u9fff]/);
    }

    expect(localizeDevCacheStatusReason('unknownReason', 'custom fallback', tEn.t)).toBe('custom fallback');
    expect(localizeDevCacheStatusReason('unknownReason', undefined, tEn.t)).toBe('unknownReason');
    expect(localizeDevCacheStatusReason(undefined, 'fallback only', tEn.t)).toBe('fallback only');
    expect(localizeDevCacheStatusReason(undefined, undefined, tEn.t)).toBeUndefined();

    const subLabels = [
      '_cacache',
      '_npx',
      '_logs',
      'registry-cache',
      'registry-src',
      'git-db',
      'git-checkouts',
    ] as const;

    for (const subLabel of subLabels) {
      const zhLabel = localizeDevCacheSubLabel(subLabel, tZh.t);
      const enLabel = localizeDevCacheSubLabel(subLabel, tEn.t);
      expect(zhLabel).toBeTruthy();
      expect(zhLabel).not.toBe(subLabel);
      expect(enLabel).toBeTruthy();
      expect(enLabel).not.toBe(subLabel);
      expect(enLabel).not.toMatch(/[\u4e00-\u9fff]/);
    }

    expect(localizeDevCacheSubLabel('custom-sub', tEn.t)).toBe('custom-sub');
    expect(localizeDevCacheSubLabel(undefined, tEn.t)).toBeUndefined();
  });
});

describe('generic locale fallback chain (ja pilot)', () => {
  // Stage 2 shipped the complete ja message catalog typed against MessageKey, and
  // stage 3 registered the generated ja built-in tables (JA_RULE_COPY et al.), so
  // ja resolves its own copy with en kept as the structural fallback for any
  // future table gap — the same chain any third locale will use.
  const ja: ResolvedLocale = 'ja';
  const tJa = createTranslator(ja, { 'common.cancel': 'キャンセル' } as MessageCatalog<MessageKey>, en);
  const tZhWithFallback = createTranslator('zh-CN', zhCN, en);

  const builtinRuleItem: CleanableItemDTO = {
    id: 'cursor::/Users/me/Library/Application Support/Cursor/Cache',
    clientId: 'cursor',
    clientName: 'Cursor',
    ruleId: 'cursor-cache',
    displayName: '应用网络缓存 (Cache)',
    preferredTitle: '应用网络缓存 (Cache)',
    fileName: 'Cache',
    path: '/Users/me/Library/Application Support/Cursor/Cache',
    category: 'cache',
    recommendation: 'recommended',
    safetyNote: '应用静态资源与网络缓存，清理后按需自动重建，不影响登录。',
    requiresIndividualSelection: false,
    bulkSelectable: true,
    selected: false,
    isRecentlyModified: false,
    isSessionArtifact: false,
    isDirectory: true,
    isCustom: false,
    sizeBytes: 1024,
    fileCount: 3,
    modifiedAt: '2026-11-30T00:00:00Z',
  };

  const pluginItem: CleanableItemDTO = {
    ...builtinRuleItem,
    id: 'acme-ai::/Users/me/Library/Caches/AcmeAI/Cache',
    clientId: 'acme-ai',
    clientName: 'Acme 智能助手',
    ruleId: 'acme-cache',
    displayName: '应用缓存',
    preferredTitle: '应用缓存',
    path: '/Users/me/Library/Caches/AcmeAI/Cache',
    safetyNote: '应用静态缓存，清理后自动重建。',
  };

  const extensionItem: CleanableItemDTO = {
    ...builtinRuleItem,
    id: 'cursor::/Users/me/Library/Caches/Cursor/wasm',
    clientId: 'cursor',
    ruleId: 'cursor-extra-wasm',
    displayName: '额外 WASM 缓存',
    preferredTitle: '额外 WASM 缓存',
    fileName: 'wasm',
    path: '/Users/me/Library/Caches/Cursor/wasm',
    safetyNote: '编译后的 WebAssembly 缓存，清理后可自动重建。',
  };

  const enOnlyPlugin: InstalledPluginDTO = {
    id: 'cursor-extra-rules',
    kind: 'extension',
    extendsClientId: 'cursor',
    version: '1.0.0',
    name: 'Cursor 扩展清理',
    description: '补充 Cursor 额外缓存路径',
    enabled: true,
    status: 'active',
    trustTier: 'localUnverified',
    tampered: false,
    ruleCount: 1,
    droppedRules: [],
    hasUninstall: false,
    uninstallActive: false,
    locales: {
      en: {
        name: 'Cursor Extra Rules',
        description: 'Additional cache rules for Cursor',
        rules: {
          'cursor-extra-wasm': {
            displayName: 'Extra WASM Cache',
            explanation: 'Compiled WebAssembly cache regenerated automatically.',
          },
        },
        installEntries: {},
      },
    },
  };

  const enAndZhPlugin: InstalledPluginDTO = {
    id: 'acme-ai',
    kind: 'client',
    version: '1.0.0',
    name: 'Acme 智能助手',
    description: 'Acme 本地缓存与日志清理规则',
    enabled: true,
    status: 'active',
    trustTier: 'officialRegistry',
    tampered: false,
    ruleCount: 1,
    droppedRules: [],
    hasUninstall: true,
    uninstallActive: true,
    locales: {
      en: {
        name: 'Acme AI Assistant',
        description: 'Cleanup rules for Acme AI local caches and logs',
        rules: {
          'acme-cache': {
            displayName: 'Acme Network Cache',
            explanation: 'Static HTTP cache rebuilt automatically on launch.',
          },
        },
        installEntries: {
          'acme-app': 'Acme AI Desktop App',
        },
      },
      'zh-CN': {
        name: 'Acme 智算客户端',
        description: 'Acme 客户端缓存与运行日志清理',
        rules: {
          'acme-cache': {
            displayName: 'Acme 网络缓存',
            explanation: '静态缓存，启动后自动重建。',
          },
        },
        installEntries: {
          'acme-app': 'Acme AI 桌面应用',
        },
      },
    },
  };

  afterEach(() => {
    setPluginLocaleCatalog([]);
  });

  it('degrades message lookups current catalog → en catalog → raw fallback', () => {
    expect(tJa.t('common.cancel')).toBe('キャンセル');
    expect(tJa.t('common.all')).toBe('All');
    expect(tJa.t('common.itemsCount', { count: 5 })).toBe('5 items');
    expect(tJa.hasKey('app.scanExpired')).toBe(true);
    expect(tJa.resolveLocalizedMessage({ key: 'app.scanExpired' }, '中文兜底')).toBe(
      'The previous scan result has expired. Please rescan.'
    );
    expect(tJa.resolveLocalizedMessage({ key: 'not.in.any.catalog' }, '中文兜底')).toBe('中文兜底');
  });

  it('never consults the fallback layer for baseline zh-CN lookups', () => {
    expect(
      tZhWithFallback.resolveLocalizedMessage({ key: 'nonexistent.future.key' }, '原始中文说明')
    ).toBe('原始中文说明');
  });

  it('localizes built-in rules from the ja table, zh-CN stops at the raw DTO baseline', () => {
    const localized = localizeItem(builtinRuleItem, tJa);
    expect(localized.displayName).toBe(JA_RULE_COPY['cursor-cache'].displayName);
    expect(localized.preferredTitle).toBe(JA_RULE_COPY['cursor-cache'].displayName);
    expect(localized.safetyNote).toBe(JA_RULE_COPY['cursor-cache'].explanation);
    // The ja table must not silently serve the English copy.
    expect(localized.displayName).not.toBe(EN_RULE_COPY['cursor-cache'].displayName);
    expect(localized.displayName).toMatch(/[\u30a0-\u30ff\u3040-\u309f]/);

    const zhLocalized = localizeItem(builtinRuleItem, tZhWithFallback);
    expect(zhLocalized.displayName).toBe(builtinRuleItem.displayName);
    expect(zhLocalized.safetyNote).toBe(builtinRuleItem.safetyNote);
  });

  it('localizes plugin rules ja → en overlay, zh-CN keeps the raw DTO text', () => {
    setPluginLocaleCatalog([enAndZhPlugin]);
    const localized = localizeItem(pluginItem, tJa);
    expect(localized.displayName).toBe('Acme Network Cache');
    expect(localized.safetyNote).toBe('Static HTTP cache rebuilt automatically on launch.');

    setPluginLocaleCatalog([enOnlyPlugin]);
    expect(localizeItem(extensionItem, tZhWithFallback).displayName).toBe('额外 WASM 缓存');
  });

  it('localizes uninstall entry names from the ja tables and en overlay', () => {
    expect(localizeUninstallEntryName({ id: 'codex-app', displayName: 'Codex 桌面版' }, ja)).toBe(
      JA_INSTALL_ENTRY_NAMES['codex-app']
    );
    setPluginLocaleCatalog([enAndZhPlugin]);
    expect(localizeUninstallEntryName({ id: 'acme-app', displayName: 'Acme 桌面版' }, ja)).toBe(
      'Acme AI Desktop App'
    );
  });

  it('uses Windows Recycle Bin / File Explorer terminology across zh-CN, en, and ja', () => {
    const tEnLocal = createTranslator('en', en);
    const tZhLocal = createTranslator('zh-CN', zhCN);
    const tJaLocal = createTranslator('ja', jaCatalog);

    expect(localizeDevCacheStatusReason('trashFailed', undefined, tZhLocal.t, 'windows', 'zh-CN')).toContain('回收站');
    expect(localizeDevCacheStatusReason('trashFailed', undefined, tEnLocal.t, 'windows', 'en')).toContain('Recycle Bin');
    expect(localizeDevCacheStatusReason('trashFailed', undefined, tEnLocal.t, 'macos')).toContain('Trash');

    const appFailure = {
      reason: '移入废纸篓失败：Access denied（若应用由管理员安装，请在访达中手动移除）',
      reasonMessage: { key: 'core.uninstall.trashAppFailed', params: { detail: 'Access denied' } },
    };
    expect(localizeFailureReason(appFailure, tZhLocal, 'windows')).toContain('回收站');
    expect(localizeFailureReason(appFailure, tZhLocal, 'windows')).toContain('文件资源管理器');
    expect(localizeFailureReason(appFailure, tEnLocal, 'windows')).toContain('Recycle Bin');
    expect(localizeFailureReason(appFailure, tEnLocal, 'windows')).toContain('File Explorer');
    expect(localizeFailureReason(appFailure, tJaLocal, 'windows')).toContain('エクスプローラー');

    expect(abbreviatePath('C:/Users/Alice/workspace/ai-cleaner', 'windows')).toBe('~/workspace/ai-cleaner');
    expect(abbreviatePath('\\\\?\\C:\\Users\\Alice\\AppData\\Local', 'windows')).toBe('~\\AppData\\Local');
    expect(fileManagerName('windows', 'en')).toBe('File Explorer');
    expect(fileManagerName('windows', 'zh-CN')).toBe('文件资源管理器');
  });
});
