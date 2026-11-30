import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HandshakeResult, NormalizedSettingsDTO } from '../rpc/types';
import { BOOT_STYLE_ID, bootTheme, revealBootRoot } from './bootTheme';

const HELLO = { protocolVersion: '1.0', coreVersion: '1.0', platform: 'windows', capabilities: [] } as unknown as HandshakeResult;
const SAVED: NormalizedSettingsDTO = { appearanceMode: 'dark', themeId: 'kiroween', seasonalPromptYear: null, language: 'system' };

type Delayed = { delayMs: number | null; outcome?: 'resolve' | 'reject' };

/** 在 `delayMs` 后完成；`null` 表示永不返回，`'reject'` 表示在 `delayMs` 后失败。`delayMs: 0` 时在微任务内完成。 */
function delayed<T>({ delayMs, outcome }: Delayed, value: T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (delayMs === null) return;
    const settle = () => (outcome === 'reject' ? reject(new Error('boom')) : resolve(value));
    if (delayMs === 0) queueMicrotask(settle);
    else setTimeout(settle, delayMs);
  });
}

/** 设置在 `settings.delayMs` 后返回；握手默认立即成功，可用 `handshake` 改为延迟、挂起或失败。 */
function makeCore(settings: Delayed, handshakeFails = false, handshake: Delayed = { delayMs: 0 }) {
  const getSettings = vi.fn(() => delayed(settings, SAVED));
  const handshakeFn = vi.fn(() =>
    delayed(handshakeFails ? { delayMs: handshake.delayMs, outcome: 'reject' } : handshake, HELLO),
  );
  return { handshake: handshakeFn, getSettings };
}

const root = document.documentElement;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  delete root.dataset.themeKey;
  delete root.dataset.theme;
  delete root.dataset.platform;
});

describe('bootTheme', () => {
  it('applies the saved theme when settings arrive within 1000 ms', async () => {
    const core = makeCore({ delayMs: 10 });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(10);
    const boot = await pending;
    expect(boot.bootFallback).toBe(false);
    expect(boot.initialState).toEqual({ themeId: 'kiroween', appearanceMode: 'dark', systemDark: false });
    expect(boot.platform).toBe('windows');
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(root.dataset.platform).toBe('windows');
    await expect(boot.lateSettings).resolves.toBeNull();
  });

  it('falls back to default + system at 1000 ms and hands late settings over', async () => {
    const core = makeCore({ delayMs: 1500 });
    const pending = bootTheme(core, { systemDark: () => true });
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const boot = await pending;
    expect(boot.bootFallback).toBe(true);
    expect(boot.initialState).toEqual({ themeId: 'default', appearanceMode: 'system', systemDark: true });
    expect(root.dataset.themeKey).toBe('dark');
    await vi.advanceTimersByTimeAsync(500);
    await expect(boot.lateSettings).resolves.toEqual({ themeId: 'kiroween', appearanceMode: 'dark' });
  });

  it('falls back when settings never arrive', async () => {
    const core = makeCore({ delayMs: null });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(1001);
    const boot = await pending;
    expect(boot.bootFallback).toBe(true);
    expect(root.dataset.themeKey).toBe('light');
  });

  it('falls back immediately when the settings read is rejected', async () => {
    const core = makeCore({ delayMs: 5, outcome: 'reject' });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(5);
    const boot = await pending;
    expect(boot.bootFallback).toBe(true);
    expect(boot.initialState.appearanceMode).toBe('system');
    await expect(boot.lateSettings).resolves.toBeNull();
  });

  it('falls back without reading settings when the handshake fails', async () => {
    const core = makeCore({ delayMs: 10 }, true);
    const boot = await bootTheme(core, { systemDark: () => false });
    expect(boot).toMatchObject({ bootFallback: true, platform: null });
    expect(core.getSettings).not.toHaveBeenCalled();
    await expect(boot.lateSettings).resolves.toBeNull();
  });

  it('falls back at 1000 ms when the handshake hangs (5.15)', async () => {
    const core = makeCore({ delayMs: 10 }, false, { delayMs: null });
    const pending = bootTheme(core, { systemDark: () => false });
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const boot = await pending;
    expect(boot).toMatchObject({ bootFallback: true, platform: null });
    expect(boot.initialState).toEqual({ themeId: 'default', appearanceMode: 'system', systemDark: false });
    expect(root.dataset.themeKey).toBe('light');
    expect(core.getSettings).not.toHaveBeenCalled();
  });

  it('carries the early UA platform guess when the handshake hangs past 1000 ms', async () => {
    // public/boot-platform.js 已在首帧前写入预判。
    root.dataset.platform = 'linux';
    const core = makeCore({ delayMs: 10 }, false, { delayMs: null });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(1001);
    const boot = await pending;
    expect(boot).toMatchObject({ bootFallback: true, platform: 'linux' });
    expect(root.dataset.platform).toBe('linux');
  });

  it('carries the early UA platform guess when the handshake fails, and ignores an invalid guess', async () => {
    root.dataset.platform = 'windows';
    await expect(bootTheme(makeCore({ delayMs: 10 }, true), { systemDark: () => false })).resolves.toMatchObject({
      bootFallback: true,
      platform: 'windows',
    });
    root.dataset.platform = 'amiga';
    await expect(bootTheme(makeCore({ delayMs: 10 }, true), { systemDark: () => false })).resolves.toMatchObject({
      platform: null,
    });
  });

  it('applies the saved theme when handshake + settings finish within 1000 ms together', async () => {
    const core = makeCore({ delayMs: 300 }, false, { delayMs: 600 });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(900);
    const boot = await pending;
    expect(boot.bootFallback).toBe(false);
    expect(boot.platform).toBe('windows');
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(root.dataset.platform).toBe('windows');
  });

  it('applies the saved theme when handshake + settings finish at exactly 1000 ms (deadline is inclusive)', async () => {
    const core = makeCore({ delayMs: 400 }, false, { delayMs: 600 });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(1000);
    const boot = await pending;
    expect(boot.bootFallback).toBe(false);
    expect(root.dataset.themeKey).toBe('kiroween');
    await expect(boot.lateSettings).resolves.toBeNull();
  });

  it('falls back when handshake + settings finish at 1001 ms, then hands the settings over', async () => {
    const core = makeCore({ delayMs: 401 }, false, { delayMs: 600 });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(1001);
    const boot = await pending;
    expect(boot.bootFallback).toBe(true);
    expect(root.dataset.themeKey).toBe('light');
    await expect(boot.lateSettings).resolves.toEqual({ themeId: 'kiroween', appearanceMode: 'dark' });
  });

  it('falls back when handshake + settings together exceed 1000 ms, then hands the settings over', async () => {
    const core = makeCore({ delayMs: 300 }, false, { delayMs: 800 });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(1001);
    const boot = await pending;
    // 握手已在 800 ms 完成，平台照常带出；设置读取还差 100 ms。
    expect(boot).toMatchObject({ bootFallback: true, platform: 'windows' });
    expect(root.dataset.themeKey).toBe('light');
    await vi.advanceTimersByTimeAsync(100);
    await expect(boot.lateSettings).resolves.toEqual({ themeId: 'kiroween', appearanceMode: 'dark' });
  });

  it('still reads settings and delivers them late when a slow handshake succeeds after the fallback', async () => {
    const core = makeCore({ delayMs: 10 }, false, { delayMs: 1200 });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(1001);
    const boot = await pending;
    expect(boot).toMatchObject({ bootFallback: true, platform: null });
    root.dataset.platform = 'macos';
    await vi.advanceTimersByTimeAsync(210);
    expect(core.getSettings).toHaveBeenCalledTimes(1);
    await expect(boot.lateSettings).resolves.toEqual({ themeId: 'kiroween', appearanceMode: 'dark' });
    // 回退渲染之后不再改写根元素的平台，交给 App 的握手处理。
    expect(root.dataset.platform).toBe('macos');
  });

  it('resolves lateSettings to null when a slow handshake fails after the fallback', async () => {
    const core = makeCore({ delayMs: 10 }, true, { delayMs: 1200 });
    const pending = bootTheme(core, { systemDark: () => false });
    await vi.advanceTimersByTimeAsync(1001);
    const boot = await pending;
    expect(boot.bootFallback).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await expect(boot.lateSettings).resolves.toBeNull();
    expect(core.getSettings).not.toHaveBeenCalled();
  });
});

describe('revealBootRoot', () => {
  it('removes the boot style element', () => {
    const style = document.createElement('style');
    style.id = BOOT_STYLE_ID;
    document.head.appendChild(style);
    revealBootRoot();
    expect(document.getElementById(BOOT_STYLE_ID)).toBeNull();
    revealBootRoot();
  });
});
