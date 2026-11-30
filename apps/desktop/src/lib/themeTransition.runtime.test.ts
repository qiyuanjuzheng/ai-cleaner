import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyThemeToRoot } from './themeRoot';
import type { ResolvedTheme } from './themeState';
import {
  DAWN_TRANSITION,
  FALLBACK_TRANSITION_MS,
  FX_LAYER_ID,
  XFADE_CLASS,
  registerTransitionAnimator,
  runThemeTransition,
  type TransitionAnimator,
  type TransitionSpec,
} from './themeTransition';

type DocWithVT = { startViewTransition?: unknown };

function mockMatchMedia(reduced: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({ matches: reduced && query.includes('reduce'), media: query }))
  );
}

/** 极简 View Transition：同步执行 update 回调，ready/finished 立即 resolve。 */
function installViewTransitions() {
  const skip = vi.fn();
  (document as unknown as DocWithVT).startViewTransition = vi.fn((update: () => void) => {
    let done: Promise<void>;
    try {
      update();
      done = Promise.resolve();
    } catch (error) {
      done = Promise.reject(error);
    }
    done.catch(() => undefined);
    return { updateCallbackDone: done, ready: done, finished: done.catch(() => undefined), skipTransition: skip };
  });
  return skip;
}

function fxChildren() {
  return document.getElementById(FX_LAYER_ID)?.childElementCount ?? 0;
}

const root = document.documentElement;
const unregister: Array<() => void> = [];

beforeEach(() => {
  mockMatchMedia(false);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  unregister.splice(0).forEach((fn) => fn());
  delete (document as unknown as DocWithVT).startViewTransition;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('runThemeTransition', () => {
  it('commits instantly without FX nodes under Reduced_Motion', async () => {
    mockMatchMedia(true);
    installViewTransitions();
    const commit = vi.fn();
    const handle = runThemeTransition({ kind: 'circle', commit });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(await handle.finished).toBe('instant');
    expect(document.startViewTransition).not.toHaveBeenCalled();
    expect(fxChildren()).toBe(0);
    expect(root.classList.contains(XFADE_CLASS)).toBe(false);
  });

  it('commits instantly when the theme key does not change', async () => {
    const commit = vi.fn();
    expect(await runThemeTransition({ kind: null, commit }).finished).toBe('instant');
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('cross-fades for 320 ms when View Transitions are unavailable', async () => {
    vi.useFakeTimers();
    const commit = vi.fn();
    const handle = runThemeTransition({ kind: 'summon', commit });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(root.classList.contains(XFADE_CLASS)).toBe(true);
    await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS);
    expect(await handle.finished).toBe('fallback');
    expect(root.classList.contains(XFADE_CLASS)).toBe(false);
  });

  it('runs the registered animator inside a View Transition and cleans up afterwards', async () => {
    installViewTransitions();
    let fxDuringRun = 0;
    let transitionAttr: string | undefined;
    const animator: TransitionAnimator = vi.fn((ctx) => {
      fxDuringRun = fxChildren();
      transitionAttr = ctx.root.dataset.themeTransition;
    });
    unregister.push(registerTransitionAnimator('circle', animator));
    const commit = vi.fn();
    const handle = runThemeTransition({ kind: 'circle', origin: { x: 10, y: 20 }, commit });
    expect(await handle.finished).toBe('animated');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(fxDuringRun).toBe(1);
    expect(transitionAttr).toBe('circle');
    expect(fxChildren()).toBe(0);
    expect(root.dataset.themeTransition).toBeUndefined();
  });

  it('falls back to an instant commit when the animator throws', async () => {
    const skip = installViewTransitions();
    unregister.push(
      registerTransitionAnimator('circle', () => {
        throw new Error('boom');
      })
    );
    const commit = vi.fn();
    expect(await runThemeTransition({ kind: 'circle', commit }).finished).toBe('instant');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(skip).toHaveBeenCalled();
    expect(fxChildren()).toBe(0);
    expect(root.dataset.themeTransition).toBeUndefined();
  });

  it('uses the cross-fade for summon when mask-image is unsupported', async () => {
    vi.useFakeTimers();
    installViewTransitions();
    vi.stubGlobal('CSS', { supports: () => false });
    const animator = vi.fn();
    unregister.push(registerTransitionAnimator('summon', animator));
    const handle = runThemeTransition({ kind: 'summon', commit: vi.fn() });
    await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS);
    expect(await handle.finished).toBe('fallback');
    expect(animator).not.toHaveBeenCalled();
  });
});

describe('runThemeTransition: fallbacks, errors and cleanup (8.6, 8.10, 8.11, 8.14, 13.2)', () => {
  const KIROWEEN: ResolvedTheme = { key: 'kiroween', scheme: 'dark' };
  const DARK: ResolvedTheme = { key: 'dark', scheme: 'dark' };

  beforeEach(() => {
    applyThemeToRoot({ key: 'light', scheme: 'light' }, root);
  });

  function expectClean() {
    expect(fxChildren()).toBe(0);
    expect(root.dataset.themeTransition).toBeUndefined();
    expect(root.classList.contains(XFADE_CLASS)).toBe(false);
  }

  type Path = { name: string; kind: 'circle' | 'summon' | 'dawn'; target: ResolvedTheme; setup: () => void };
  const paths: Path[] = [
    { name: 'Reduced_Motion', kind: 'circle', target: DARK, setup: () => { mockMatchMedia(true); installViewTransitions(); } },
    { name: 'no View Transitions (summon)', kind: 'summon', target: KIROWEEN, setup: () => undefined },
    {
      name: 'mask unsupported (summon)',
      kind: 'summon',
      target: KIROWEEN,
      setup: () => {
        installViewTransitions();
        vi.stubGlobal('CSS', { supports: () => false });
        unregister.push(registerTransitionAnimator('summon', vi.fn()));
      },
    },
    {
      name: 'View Transition (circle)',
      kind: 'circle',
      target: DARK,
      setup: () => {
        installViewTransitions();
        unregister.push(registerTransitionAnimator('circle', () => new Promise<void>(() => undefined)));
      },
    },
    {
      name: 'animator throws (summon)',
      kind: 'summon',
      target: KIROWEEN,
      setup: () => {
        installViewTransitions();
        vi.stubGlobal('CSS', { supports: () => true });
        unregister.push(registerTransitionAnimator('summon', () => { throw new Error('boom'); }));
      },
    },
  ];

  it.each(paths)('applies both root markers within 100 ms of the commit: $name', async ({ kind, target, setup }) => {
    vi.useFakeTimers();
    setup();
    const handle = runThemeTransition({ kind, commit: () => applyThemeToRoot(target, root) });
    // 提交在调用内同步完成（时刻 0），远早于 100 ms 上限。
    await vi.advanceTimersByTimeAsync(0);
    expect(root.dataset.themeKey).toBe(target.key);
    expect(root.dataset.theme).toBe(target.scheme);
    handle.skip();
    await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS);
    await handle.finished;
    expect(root.dataset.themeKey).toBe(target.key);
    expectClean();
  });

  it.each(['summon', 'dawn'] as const)(
    'without View Transitions, %s still applies the target palette via the cross-fade (8.14)',
    async (kind) => {
      vi.useFakeTimers();
      const target = kind === 'summon' ? KIROWEEN : DARK;
      if (kind === 'dawn') applyThemeToRoot(KIROWEEN, root);
      const handle = runThemeTransition({ kind, commit: () => applyThemeToRoot(target, root) });
      expect(root.dataset.themeKey).toBe(target.key);
      expect(root.dataset.theme).toBe('dark');
      expect(root.classList.contains(XFADE_CLASS)).toBe(true);
      expect(fxChildren()).toBe(0);
      await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS - 1);
      expect(root.classList.contains(XFADE_CLASS)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await handle.finished).toBe('fallback');
      expectClean();
    }
  );

  it('uses the cross-fade for dawn when mask-image is unsupported', async () => {
    vi.useFakeTimers();
    installViewTransitions();
    vi.stubGlobal('CSS', { supports: () => false });
    const animator = vi.fn();
    unregister.push(registerTransitionAnimator('dawn', animator));
    const commit = vi.fn();
    const handle = runThemeTransition({ kind: 'dawn', commit });
    expect(commit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS);
    expect(await handle.finished).toBe('fallback');
    expect(animator).not.toHaveBeenCalled();
    expect(document.startViewTransition).not.toHaveBeenCalled();
    expectClean();
  });

  it('accepts the prefixed -webkit-mask-image for summon', async () => {
    installViewTransitions();
    vi.stubGlobal('CSS', { supports: (prop: string) => prop === '-webkit-mask-image' });
    const animator = vi.fn();
    unregister.push(registerTransitionAnimator('summon', animator));
    expect(await runThemeTransition({ kind: 'summon', commit: vi.fn() }).finished).toBe('animated');
    expect(animator).toHaveBeenCalledTimes(1);
  });

  it('circle does not require mask support', async () => {
    installViewTransitions();
    vi.stubGlobal('CSS', { supports: () => false });
    const animator = vi.fn();
    unregister.push(registerTransitionAnimator('circle', animator));
    expect(await runThemeTransition({ kind: 'circle', commit: vi.fn() }).finished).toBe('animated');
    expect(animator).toHaveBeenCalledTimes(1);
  });

  it('cross-fades when no animator is registered for the kind', async () => {
    vi.useFakeTimers();
    installViewTransitions();
    const handle = runThemeTransition({ kind: 'circle', commit: vi.fn() });
    expect(root.classList.contains(XFADE_CLASS)).toBe(true);
    await vi.advanceTimersByTimeAsync(FALLBACK_TRANSITION_MS);
    expect(await handle.finished).toBe('fallback');
    expect(document.startViewTransition).not.toHaveBeenCalled();
  });

  it('commits instantly without a View Transition when the phase data is invalid (8.13 → 8.11)', async () => {
    installViewTransitions();
    vi.stubGlobal('CSS', { supports: () => true });
    const animator = vi.fn();
    unregister.push(registerTransitionAnimator('dawn', animator));
    const spec = DAWN_TRANSITION as { phases: TransitionSpec['phases'] };
    const original = spec.phases;
    spec.phases = [...original].reverse();
    try {
      const commit = vi.fn();
      const handle = runThemeTransition({ kind: 'dawn', commit });
      expect(commit).toHaveBeenCalledTimes(1);
      expect(await handle.finished).toBe('instant');
      expect(document.startViewTransition).not.toHaveBeenCalled();
      expect(animator).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalled();
      expectClean();
    } finally {
      spec.phases = original;
    }
  });

  it('falls back to an instant commit when the animator rejects asynchronously', async () => {
    const skip = installViewTransitions();
    unregister.push(registerTransitionAnimator('circle', async () => {
      await Promise.resolve();
      throw new Error('late boom');
    }));
    const commit = vi.fn();
    expect(await runThemeTransition({ kind: 'circle', commit }).finished).toBe('instant');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(skip).toHaveBeenCalled();
    expectClean();
  });

  it('keeps the app usable when the commit itself throws inside the update callback', async () => {
    installViewTransitions();
    const animator = vi.fn();
    unregister.push(registerTransitionAnimator('circle', animator));
    const commit = vi.fn(() => {
      throw new Error('commit failed');
    });
    expect(await runThemeTransition({ kind: 'circle', commit }).finished).toBe('instant');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(animator).not.toHaveBeenCalled();
    expectClean();
  });

  it('skip() cancels tracked animations and removes the FX node synchronously', async () => {
    installViewTransitions();
    const cancel = vi.fn();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => (started = resolve));
    unregister.push(registerTransitionAnimator('circle', (ctx) => {
      ctx.track({ cancel } as unknown as Animation);
      started();
      return new Promise<void>(() => undefined);
    }));
    const handle = runThemeTransition({ kind: 'circle', commit: () => applyThemeToRoot(DARK, root) });
    await ready;
    expect(fxChildren()).toBe(1);
    handle.skip();
    expect(fxChildren()).toBe(0);
    expect(cancel).toHaveBeenCalled();
    expect(await handle.finished).toBe('instant');
    expect(root.dataset.themeKey).toBe('dark');
    expectClean();
  });
});
