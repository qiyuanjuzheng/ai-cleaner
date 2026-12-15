import { describe, expect, it, vi } from 'vitest';

import { CoreClient, type CoreTransport } from './client';

function makeClient(response: unknown) {
  const request = vi.fn(async () => response);
  const revealInventoryItem = vi.fn(async () => {});
  const transport = {
    request,
    onNotification: () => () => {},
    onMenuAction: () => () => {},
    revealScanItem: async () => {},
    revealWorkspacePath: async () => {},
    revealExcludedItem: async () => {},
    revealInventoryItem,
    pickDirectory: async () => null,
    getHostPlatform: async () => 'macos' as const,
  } as unknown as CoreTransport;
  return { client: new CoreClient(transport), request, revealInventoryItem };
}

describe('CoreClient handshake', () => {
  it('sends core.handshake once and shares the result between callers', async () => {
    const { client, request } = makeClient({ protocolVersion: '1.0', platform: 'macos' });
    const [a, b] = await Promise.all([client.handshake(), client.handshake()]);
    expect(a).toBe(b);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('CoreClient settings', () => {
  it('defaults a missing themeId to default, year to null, and language to system (legacy sidecar)', async () => {
    const { client, request } = makeClient({ appearanceMode: 'dark' });
    await expect(client.getSettings()).resolves.toEqual({
      appearanceMode: 'dark',
      themeId: 'default',
      seasonalPromptYear: null,
      language: 'system',
    });
    expect(request).toHaveBeenCalledWith('settings.get', {});
  });

  it('normalizes an unknown themeId to default and unknown language to system', async () => {
    const { client } = makeClient({ appearanceMode: 'light', themeId: 'halloween', language: 'xx' });
    const settings = await client.getSettings();
    expect(settings.themeId).toBe('default');
    expect(settings.language).toBe('system');
  });

  it('keeps kiroween, numeric seasonalPromptYear, and valid language', async () => {
    const { client } = makeClient({
      appearanceMode: 'system',
      themeId: 'kiroween',
      seasonalPromptYear: 2025,
      language: 'en',
    });
    await expect(client.getSettings()).resolves.toEqual({
      appearanceMode: 'system',
      themeId: 'kiroween',
      seasonalPromptYear: 2025,
      language: 'en',
    });
  });

  it('sends only the provided fields as a partial patch', async () => {
    const { client, request } = makeClient({ appearanceMode: 'dark', themeId: 'kiroween' });
    const result = await client.setSettings({ themeId: 'kiroween' });
    expect(request).toHaveBeenCalledWith('settings.set', { themeId: 'kiroween' });
    expect(result.themeId).toBe('kiroween');
  });

  it('sends a legacy appearanceMode-only patch unchanged', async () => {
    const { client, request } = makeClient({ appearanceMode: 'system' });
    await client.setSettings({ appearanceMode: 'system' });
    expect(request).toHaveBeenCalledWith('settings.set', { appearanceMode: 'system' });
  });
});

describe('CoreClient inventory', () => {
  it('calls inventory.list with empty params', async () => {
    const snapshot = {
      revision: 1,
      generatedAt: '2026-12-04T15:00:00Z',
      sources: [],
      rejectedSources: [],
      skillEntities: [],
      unlinkedMounts: [],
      groups: [],
      mcpServers: [],
    };
    const { client, request } = makeClient(snapshot);
    await expect(client.listInventory()).resolves.toEqual(snapshot);
    expect(request).toHaveBeenCalledWith('inventory.list', {});
  });

  it('forwards revealInventoryItem to the transport', async () => {
    const { client, revealInventoryItem } = makeClient({});
    await client.revealInventoryItem('ent-1');
    expect(revealInventoryItem).toHaveBeenCalledWith('ent-1');
  });
});

describe('CoreClient devCache', () => {
  it('calls devCache.scan with empty params or forceRefresh flag', async () => {
    const snapshot = {
      snapshotID: 'snap-1',
      scannedAt: '2026-12-07T05:00:00Z',
      items: [],
      totalBytes: 0,
      readyTrashBytes: 0,
      readyPruneTotalBytes: 0,
      configuredRepoRootCount: 0,
    };
    const { client, request } = makeClient(snapshot);
    await expect(client.scanDevCaches()).resolves.toEqual(snapshot);
    expect(request).toHaveBeenLastCalledWith('devCache.scan', {});

    await expect(client.scanDevCaches(true)).resolves.toEqual(snapshot);
    expect(request).toHaveBeenLastCalledWith('devCache.scan', { forceRefresh: true });
  });

  it('calls devCache.preview, devCache.execute, and devCache.resolvePath', async () => {
    const { client, request } = makeClient({ path: '/tmp/cache' });
    await client.previewDevCacheCleanup('snap-1', ['devcache:bun:cache']);
    expect(request).toHaveBeenLastCalledWith('devCache.preview', {
      snapshotID: 'snap-1',
      itemIDs: ['devcache:bun:cache'],
    });

    await client.executeDevCacheCleanup('snap-1', ['devcache:bun:cache']);
    expect(request).toHaveBeenLastCalledWith('devCache.execute', {
      snapshotID: 'snap-1',
      itemIDs: ['devcache:bun:cache'],
    });

    await expect(client.resolveDevCachePath('snap-1', 'devcache:bun:cache')).resolves.toEqual({
      path: '/tmp/cache',
    });
    expect(request).toHaveBeenLastCalledWith('devCache.resolvePath', {
      snapshotID: 'snap-1',
      itemID: 'devcache:bun:cache',
    });
  });
});
