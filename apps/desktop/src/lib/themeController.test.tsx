import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClient, type CoreTransport } from '../rpc/client';
import {
  SYSTEM_DARK_QUERY,
  ThemeProvider,
  useThemeController,
  type SavedThemeSettings,
  type ThemeControllerValue,
} from './themeController';
import type { ThemeState } from './themeState';
import { FALLBACK_TRANSITION_MS, FX_LAYER_ID, XFADE_CLASS, registerTransitionAnimator } from './themeTransition';

interface PendingRequest {
  method: string;
  params: Record<string, unknown>;
  resolve(value: unknown): void;
  reject(err: unknown): void;
}

/** 每个请求都挂起，由测试决定何时、以何种顺序完成。 */
function makeCore(setWindowScheme?: (scheme: 'light' | 'dark') => Promise<void>) {
  const requests: PendingRequest[] = [];
  const transport = {
    request: (method: string, params: Record<string, unknown> = {}) =>
      new Promise((resolve, reject) => {
        requests.push({ method, params, resolve, reject });
      }),
    onNotification: () => () => {},
    onMenuAction: () => () => {},
    revealScanItem: async () => {},
    revealExcludedItem: async () => {},
    pickDirectory: async () => null,
    getHostPlatform: async () => 'macos' as const,
    setWindowScheme,
  } as unknown as CoreTransport;
  return { core: new CoreClient(transport), requests };
}

type MqlListener = (event: MediaQueryListEvent) => void;

/**
 * 可控的 `MediaQueryList`：`change(dark)` 像 WebKit 一样更新 `matches` 并同步派发 `change`。
 * `legacy` 模拟只支持 addListener / removeListener 的旧版 WebKit。
 */
function installMatchMedia(initialDark: boolean, { legacy = false }: { legacy?: boolean } = {}) {
  const listeners = new Set<MqlListener>();
  const queries: string[] = [];
  const mql = {
    matches: initialDark,
    media: SYSTEM_DARK_QUERY,
    onchange: null,
    addListener: (listener: MqlListener) => listeners.add(listener),
    removeListener: (listener: MqlListener) => listeners.delete(listener),
    addEventListener: legacy ? undefined : (_type: string, listener: MqlListener) => listeners.add(listener),
    removeEventListener: legacy ? undefined : (_type: string, listener: MqlListener) => listeners.delete(listener),
    dispatchEvent: () => false,
  };
  window.matchMedia = ((query: string) => {
    queries.push(query);
    return mql as unknown as MediaQueryList;
  }) as typeof window.matchMedia;
  const change = (dark: boolean) => {
    mql.matches = dark;
    act(() => {
      for (const listener of [...listeners]) listener({ matches: dark, media: SYSTEM_DARK_QUERY } as MediaQueryListEvent);
    });
  };
  return { change, listeners, queries };
}

function setup(
  initialState: ThemeState,
  lateSettings?: Promise<SavedThemeSettings | null>,
  setWindowScheme?: (scheme: 'light' | 'dark') => Promise<void>,
) {
  const { core, requests } = makeCore(setWindowScheme);
  const controller: { current: ThemeControllerValue | null } = { current: null };
  function Probe() {
    const value = useThemeController();
    controller.current = value;
    return (
      <span data-testid="probe" data-choice={value.choice} data-key={value.resolved.key}>
        {value.state.appearanceMode}
      </span>
    );
  }
  const { unmount } = render(
    <ThemeProvider core={core} initialState={initialState} lateSettings={lateSettings}>
      <Probe />
    </ThemeProvider>,
  );
  const ctl = () => controller.current!;
  return { ctl, requests, unmount };
}

const root = document.documentElement;
const flush = () => act(async () => {});

const originalMatchMedia = window.matchMedia;

afterEach(() => {
  delete root.dataset.themeKey;
  delete root.dataset.theme;
  window.matchMedia = originalMatchMedia;
  vi.restoreAllMocks();
});

/** Reduced_Motion：切换瞬时完成，没有过渡。 */
function reduceMotion() {
  const base = window.matchMedia;
  window.matchMedia = ((query: string) =>
    query.includes('reduced-motion') ? ({ matches: true, media: query } as MediaQueryList) : base(query)) as typeof window.matchMedia;
}
describe('ThemeController window scheme sync', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it('syncs the resolved scheme on mount and right away on each change without a transition', async () => {
    installMatchMedia(false);
    reduceMotion();
    const spy = vi.fn(async () => {});
    const { ctl } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false }, undefined, spy);
    expect(spy).toHaveBeenLastCalledWith('light');
    act(() => ctl().selectTheme('kiroween', { source: 'panel' }));
    await flush();
    expect(spy).toHaveBeenLastCalledWith('dark');
    act(() => ctl().selectTheme('dark', { source: 'panel' }));
    await flush();
    expect(spy).toHaveBeenLastCalledWith('dark');
    act(() => ctl().selectTheme('light', { source: 'panel' }));
    await flush();
    expect(spy).toHaveBeenLastCalledWith('light');
  });
  it('follows system appearance changes', async () => {
    const mm = installMatchMedia(false);
    reduceMotion();
    const spy = vi.fn(async () => {});
    setup({ themeId: 'default', appearanceMode: 'system', systemDark: false }, undefined, spy);
    expect(spy).toHaveBeenLastCalledWith('light');
    act(() => mm.change(true));
    await flush();
    expect(spy).toHaveBeenLastCalledWith('dark');
  });
  it('defers the native scheme sync until the transition has finished', async () => {
    vi.useFakeTimers();
    installMatchMedia(false);
    const spy = vi.fn(async () => {});
    const { ctl } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false }, undefined, spy);
    spy.mockClear();
    // 没有注册 animator：走降级淡入淡出（320 ms），原生外观在其结束后才同步。
    act(() => ctl().selectTheme('dark', { source: 'panel' }));
    await flush();
    expect(root.dataset.themeKey).toBe('dark');
    expect(spy).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS + 10);
    });
    expect(spy).toHaveBeenCalledExactlyOnceWith('dark');
  });
  it('does not sync for an interrupted transition; only the last selection syncs', async () => {
    vi.useFakeTimers();
    installMatchMedia(false);
    const spy = vi.fn(async () => {});
    const { ctl } = setup({ themeId: 'default', appearanceMode: 'dark', systemDark: false }, undefined, spy);
    spy.mockClear();
    act(() => ctl().selectTheme('light', { source: 'panel' }));
    act(() => ctl().selectTheme('kiroween', { source: 'panel' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS + 10);
    });
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(spy).toHaveBeenCalledExactlyOnceWith('dark');
  });
  it('ignores a failing call and still applies the theme', async () => {
    installMatchMedia(false);
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const spy = vi.fn(async () => {
      throw new Error('boom');
    });
    const { ctl } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false }, undefined, spy);
    act(() => ctl().selectTheme('kiroween', { source: 'panel' }));
    await flush();
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(debug).toHaveBeenCalled();
  });
});
describe('ThemeController', () => {
  it('applies the initial state to the root on mount', () => {
    setup({ themeId: 'kiroween', appearanceMode: 'light', systemDark: false });
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(root.dataset.theme).toBe('dark');
  });

  it('selectTheme updates the root and rendered state synchronously', () => {
    const { ctl } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
    act(() => {
      ctl().selectTheme('dark', { source: 'panel' });
      // 同一调用内已完成提交，无需等待微任务。
      expect(root.dataset.themeKey).toBe('dark');
      expect(root.dataset.theme).toBe('dark');
      expect(screen.getByTestId('probe')).toHaveAttribute('data-key', 'dark');
    });
    expect(ctl().choice).toBe('dark');
  });

  it('selecting Kiroween keeps appearanceMode, leaving restores it (4.1, 4.4, 4.5)', async () => {
    installMatchMedia(true);
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: true });
    act(() => ctl().selectTheme('kiroween', { source: 'menu' }));
    expect(ctl().state).toEqual({ themeId: 'kiroween', appearanceMode: 'system', systemDark: true });
    expect(ctl().choice).toBe('kiroween');
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(requests[0].params).toEqual({ themeId: 'kiroween', appearanceMode: 'system' });

    requests[0].resolve({ appearanceMode: 'system', themeId: 'kiroween' });
    await flush();
    act(() => ctl().selectTheme('light', { source: 'panel' }));
    expect(ctl().state).toEqual({ themeId: 'default', appearanceMode: 'light', systemDark: true });
    expect(root.dataset.themeKey).toBe('light');
    expect(requests[1].params).toEqual({ themeId: 'default', appearanceMode: 'light' });
  });

  it.each(['panel', 'menu', 'invitation', 'system'] as const)('persists {themeId, appearanceMode} for source %s', (source) => {
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
    act(() => ctl().selectTheme('system', { source }));
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('settings.set');
    expect(requests[0].params).toEqual({ themeId: 'default', appearanceMode: 'system' });
  });

  it('does not persist for source boot', async () => {
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false });
    act(() => ctl().selectTheme('kiroween', { source: 'boot', origin: { x: 10, y: 10 } }));
    await flush();
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(requests).toHaveLength(0);
  });

  it('keeps the applied theme and logs when persistence fails (3.13)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
    act(() => ctl().selectTheme('kiroween', { source: 'panel' }));
    requests[0].reject({ code: -32603, message: 'disk full' });
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(ctl().state.themeId).toBe('kiroween');
  });

  it('persists only the latest selection when selections overlap', async () => {
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
    act(() => ctl().selectTheme('dark', { source: 'panel' }));
    act(() => ctl().selectTheme('system', { source: 'panel' }));
    act(() => ctl().selectTheme('kiroween', { source: 'menu' }));
    // 第一次写入仍在途，中间的选择被合并，不会并发发送。
    expect(requests).toHaveLength(1);
    expect(root.dataset.themeKey).toBe('kiroween');

    // 较早的写入晚返回，不影响已应用的主题，随后发送最新选择。
    requests[0].resolve({ appearanceMode: 'dark', themeId: 'default' });
    await flush();
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(ctl().state).toEqual({ themeId: 'kiroween', appearanceMode: 'system', systemDark: false });
    expect(requests).toHaveLength(2);
    expect(requests[1].params).toEqual({ themeId: 'kiroween', appearanceMode: 'system' });

    requests[1].resolve({ appearanceMode: 'system', themeId: 'kiroween' });
    await flush();
    expect(requests).toHaveLength(2);
  });

  it('sends the latest selection after an earlier write fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
    act(() => ctl().selectTheme('dark', { source: 'panel' }));
    act(() => ctl().selectTheme('light', { source: 'panel' }));
    requests[0].reject(new Error('io'));
    await flush();
    expect(requests).toHaveLength(2);
    expect(requests[1].params).toEqual({ themeId: 'default', appearanceMode: 'light' });
    expect(root.dataset.themeKey).toBe('light');
  });

  it('setSystemDark changes display only in default + system, without persisting', () => {
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false });
    act(() => ctl().setSystemDark(true));
    expect(root.dataset.themeKey).toBe('dark');
    act(() => ctl().selectTheme('kiroween', { source: 'boot' }));
    act(() => ctl().setSystemDark(false));
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(ctl().state.systemDark).toBe(false);
    expect(requests).toHaveLength(0);
  });

  describe('system appearance subscription (4.6–4.8)', () => {
    it('re-resolves immediately in default + system, without persisting', () => {
      const media = installMatchMedia(false);
      const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false });
      expect(media.queries).toEqual([SYSTEM_DARK_QUERY]);
      expect(root.dataset.themeKey).toBe('light');

      media.change(true);
      expect(root.dataset.themeKey).toBe('dark');
      expect(root.dataset.theme).toBe('dark');
      expect(screen.getByTestId('probe')).toHaveAttribute('data-key', 'dark');
      expect(ctl().state.systemDark).toBe(true);

      media.change(false);
      expect(root.dataset.themeKey).toBe('light');
      expect(root.dataset.theme).toBe('light');
      expect(requests).toHaveLength(0);
    });

    it.each([
      { themeId: 'kiroween', appearanceMode: 'system', key: 'kiroween' },
      { themeId: 'kiroween', appearanceMode: 'light', key: 'kiroween' },
      { themeId: 'default', appearanceMode: 'light', key: 'light' },
      { themeId: 'default', appearanceMode: 'dark', key: 'dark' },
    ] as const)('only updates systemDark for $themeId + $appearanceMode', ({ themeId, appearanceMode, key }) => {
      const media = installMatchMedia(false);
      const { ctl, requests } = setup({ themeId, appearanceMode, systemDark: false });
      const observer = new MutationObserver(() => {});
      observer.observe(root, { attributes: true, attributeFilter: ['data-theme-key', 'data-theme'] });

      media.change(true);
      // 根元素两个属性都没有被重写。
      expect(observer.takeRecords()).toHaveLength(0);
      observer.disconnect();
      expect(root.dataset.themeKey).toBe(key);
      expect(ctl().resolved.key).toBe(key);
      expect(ctl().state).toEqual({ themeId, appearanceMode, systemDark: true });
      expect(requests).toHaveLength(0);
    });

    it('uses the latest systemDark when leaving Kiroween for system', () => {
      const media = installMatchMedia(false);
      const { ctl } = setup({ themeId: 'kiroween', appearanceMode: 'system', systemDark: false });
      media.change(true);
      expect(root.dataset.themeKey).toBe('kiroween');
      act(() => ctl().selectTheme('system', { source: 'panel' }));
      expect(root.dataset.themeKey).toBe('dark');
    });

    it('adopts the current system appearance on mount when it differs from initialState', () => {
      installMatchMedia(true);
      const { ctl } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false });
      expect(ctl().state.systemDark).toBe(true);
      expect(root.dataset.themeKey).toBe('dark');
    });

    it('treats a missing matchMedia as light', () => {
      // @ts-expect-error 模拟不支持 matchMedia 的环境
      delete window.matchMedia;
      const { ctl } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: true });
      expect(ctl().state.systemDark).toBe(false);
      expect(root.dataset.themeKey).toBe('light');
      expect(root.dataset.theme).toBe('light');
    });

    it.each([false, true])('removes the listener on unmount (legacy addListener: %s)', (legacy) => {
      const media = installMatchMedia(false, { legacy });
      const { unmount } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false });
      expect(media.listeners.size).toBe(1);
      media.change(true);
      expect(root.dataset.themeKey).toBe('dark');
      unmount();
      expect(media.listeners.size).toBe(0);
    });
  });

  it('throws when used outside ThemeProvider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    function Orphan() {
      useThemeController();
      return null;
    }
    expect(() => render(<Orphan />)).toThrow(/ThemeProvider/);
  });

  it('applies late boot settings with their saved appearanceMode and never persists (4.5, 5.16)', async () => {
    let arrive!: (saved: SavedThemeSettings | null) => void;
    const late = new Promise<SavedThemeSettings | null>((resolve) => (arrive = resolve));
    const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false }, late);
    expect(root.dataset.themeKey).toBe('light');

    arrive({ themeId: 'kiroween', appearanceMode: 'dark' });
    await flush();
    expect(ctl().state).toEqual({ themeId: 'kiroween', appearanceMode: 'dark', systemDark: false });
    expect(root.dataset.themeKey).toBe('kiroween');
    expect(requests).toHaveLength(0);
  });

  describe('transition engine wiring (3.6, 5.16, 8.5, 8.8)', () => {
    type FakeRun = { run(): void; settle(): void };
    let runs: FakeRun[];
    let unregister: Array<() => void>;

    /**
     * 像真实 WebView 一样异步执行 update 回调：由测试调用 `run()` 触发；
     * `skipTransition()` 同样会执行回调（若尚未执行）并结束过渡。
     */
    function installFakeViewTransitions() {
      runs = [];
      unregister = (['circle', 'summon', 'dawn'] as const).map((kind) =>
        registerTransitionAnimator(kind, (ctx) => new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          void ctx.transition.finished.then(() => resolve());
        })),
      );
      vi.stubGlobal('CSS', { supports: () => true });
      (document as unknown as { startViewTransition: unknown }).startViewTransition = (update: () => void) => {
        let ran = false;
        let doneResolve!: () => void;
        let readyResolve!: () => void;
        let readyReject!: (err: unknown) => void;
        let finishedResolve!: () => void;
        const updateCallbackDone = new Promise<void>((r) => (doneResolve = r));
        const ready = new Promise<void>((res, rej) => {
          readyResolve = res;
          readyReject = rej;
        });
        ready.catch(() => {});
        const finished = new Promise<void>((r) => (finishedResolve = r));
        const run = () => {
          if (ran) return;
          ran = true;
          update();
          doneResolve();
        };
        runs.push({
          run,
          settle: () => {
            run();
            readyResolve();
            finishedResolve();
          },
        });
        return {
          updateCallbackDone,
          ready,
          finished,
          skipTransition: () => {
            run();
            readyReject(new DOMException('skipped', 'AbortError'));
            finishedResolve();
          },
        };
      };
    }

    afterEach(() => {
      unregister?.splice(0).forEach((fn) => fn());
      delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
      vi.unstubAllGlobals();
    });

    const fxLayerChildren = () => document.getElementById(FX_LAYER_ID)?.childElementCount ?? 0;

    it('picks the kind via transitionKindBetween and commits inside the update callback', async () => {
      installFakeViewTransitions();
      const { ctl } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
      act(() => ctl().selectTheme('kiroween', { source: 'panel', origin: { x: 5, y: 5 } }));
      expect(root.dataset.themeTransition).toBe('summon');
      // update 回调尚未执行：仍显示旧主题。
      expect(root.dataset.themeKey).toBe('light');
      act(() => runs[0].run());
      expect(root.dataset.themeKey).toBe('kiroween');
      expect(screen.getByTestId('probe')).toHaveAttribute('data-key', 'kiroween');
      await act(async () => runs[0].settle());
      await flush();
      expect(root.dataset.themeTransition).toBeUndefined();
      expect(fxLayerChildren()).toBe(0);

      act(() => ctl().selectTheme('dark', { source: 'menu' }));
      expect(root.dataset.themeTransition).toBe('dawn');
      await act(async () => runs[1].settle());
      await flush();
      expect(root.dataset.themeKey).toBe('dark');
      expect(root.dataset.themeTransition).toBeUndefined();
    });

    it('interrupts the running transition and continues to the latest choice, persisting only it (8.5)', async () => {
      installFakeViewTransitions();
      const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
      act(() => ctl().selectTheme('kiroween', { source: 'panel' }));
      act(() => ctl().selectTheme('dark', { source: 'panel' }));
      // 被打断的 summon 的迟到 commit 被忽略，新过渡从已应用的浅色出发。
      expect(root.dataset.themeKey).toBe('light');
      expect(root.dataset.themeTransition).toBe('circle');
      expect(fxLayerChildren()).toBe(1);

      await act(async () => runs[1].settle());
      await flush();
      expect(root.dataset.themeKey).toBe('dark');
      expect(root.dataset.theme).toBe('dark');
      expect(ctl().state).toEqual({ themeId: 'default', appearanceMode: 'dark', systemDark: false });
      expect(root.dataset.themeTransition).toBeUndefined();
      expect(fxLayerChildren()).toBe(0);

      // 持久化不等待过渡；第一次写入在途时只保留最后一次选择。
      expect(requests).toHaveLength(1);
      requests[0].resolve({ appearanceMode: 'light', themeId: 'kiroween' });
      await flush();
      expect(requests).toHaveLength(2);
      expect(requests[1].params).toEqual({ themeId: 'default', appearanceMode: 'dark' });
    });

    it('system appearance changes use circle and never persist (4.8)', async () => {
      installFakeViewTransitions();
      const { ctl, requests } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false });
      act(() => ctl().setSystemDark(true));
      expect(root.dataset.themeTransition).toBe('circle');
      await act(async () => runs[0].settle());
      await flush();
      expect(root.dataset.themeKey).toBe('dark');
      expect(requests).toHaveLength(0);
    });

    it('late boot settings take the same transition path without persisting (5.16)', async () => {
      installFakeViewTransitions();
      let arrive!: (saved: SavedThemeSettings | null) => void;
      const late = new Promise<SavedThemeSettings | null>((resolve) => (arrive = resolve));
      const { requests } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false }, late);
      arrive({ themeId: 'kiroween', appearanceMode: 'dark' });
      await flush();
      expect(root.dataset.themeTransition).toBe('summon');
      await act(async () => runs[0].settle());
      await flush();
      expect(root.dataset.themeKey).toBe('kiroween');
      expect(requests).toHaveLength(0);
    });

    it('interrupting the fallback cross-fade keeps the class for the newest run only', async () => {
      vi.useFakeTimers();
      try {
        const { ctl } = setup({ themeId: 'default', appearanceMode: 'light', systemDark: false });
        act(() => ctl().selectTheme('dark', { source: 'panel' }));
        act(() => ctl().selectTheme('light', { source: 'panel' }));
        await act(async () => {});
        expect(root.classList.contains(XFADE_CLASS)).toBe(true);
        expect(root.dataset.themeKey).toBe('light');
        await act(async () => {
          vi.advanceTimersByTime(FALLBACK_TRANSITION_MS);
        });
        expect(root.classList.contains(XFADE_CLASS)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('ignores late boot settings after the user already chose a theme', async () => {
    let arrive!: (saved: SavedThemeSettings | null) => void;
    const late = new Promise<SavedThemeSettings | null>((resolve) => (arrive = resolve));
    const { ctl } = setup({ themeId: 'default', appearanceMode: 'system', systemDark: false }, late);
    act(() => ctl().selectTheme('dark', { source: 'panel' }));
    arrive({ themeId: 'kiroween', appearanceMode: 'light' });
    await flush();
    expect(ctl().state).toEqual({ themeId: 'default', appearanceMode: 'dark', systemDark: false });
  });
});
