import { describe, expect, it } from 'vitest';
import { CoreRpcError } from '../rpc/client';
import type { CleanableItemDTO } from '../rpc/types';
import { localizeError, localizeItem, localizeUninstallEntryName } from './dtoLocalizers';
import { en } from './messages/en';
import { buildLocalizedSearchHints } from './searchHints';
import { createTranslator } from './translator';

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
