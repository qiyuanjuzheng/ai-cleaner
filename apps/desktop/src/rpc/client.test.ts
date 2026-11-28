import { describe, expect, it, vi } from 'vitest';

import { CoreClient, type CoreTransport } from './client';

function makeClient(response: unknown) {
  const request = vi.fn(async () => response);
  const transport = {
    request,
    onNotification: () => () => {},
    onMenuAction: () => () => {},
    revealScanItem: async () => {},
    revealExcludedItem: async () => {},
    pickDirectory: async () => null,
    getHostPlatform: async () => 'macos' as const,
  } as unknown as CoreTransport;
  return { client: new CoreClient(transport), request };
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
  it('defaults a missing themeId to default and year to null (legacy sidecar)', async () => {
    const { client, request } = makeClient({ appearanceMode: 'dark' });
    await expect(client.getSettings()).resolves.toEqual({
      appearanceMode: 'dark',
      themeId: 'default',
      seasonalPromptYear: null,
    });
    expect(request).toHaveBeenCalledWith('settings.get', {});
  });

  it('normalizes an unknown themeId to default', async () => {
    const { client } = makeClient({ appearanceMode: 'light', themeId: 'halloween' });
    expect((await client.getSettings()).themeId).toBe('default');
  });

  it('keeps kiroween and a numeric seasonalPromptYear', async () => {
    const { client } = makeClient({
      appearanceMode: 'system',
      themeId: 'kiroween',
      seasonalPromptYear: 2025,
    });
    await expect(client.getSettings()).resolves.toEqual({
      appearanceMode: 'system',
      themeId: 'kiroween',
      seasonalPromptYear: 2025,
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
