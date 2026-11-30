import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CIRCLE_OLD_SCALE,
  circleKeyframes,
  circleRevealRadius,
  installCircleTransition,
} from './circleTransition';
import { CIRCLE_TRANSITION, FX_LAYER_ID, runThemeTransition } from './themeTransition';

type DocWithVT = { startViewTransition?: unknown };
type AnimateCall = { target: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions };

describe('circleRevealRadius', () => {
  it('reaches the farthest corner from the origin', () => {
    expect(circleRevealRadius({ x: 0, y: 0 }, 300, 400)).toBe(500);
    expect(circleRevealRadius({ x: 300, y: 400 }, 300, 400)).toBe(500);
    expect(circleRevealRadius({ x: 150, y: 200 }, 300, 400)).toBe(250);
    expect(circleRevealRadius({ x: 100, y: 100 }, 300, 400)).toBe(Math.ceil(Math.hypot(200, 300)));
  });

  it('still covers the viewport when the origin lies outside it', () => {
    expect(circleRevealRadius({ x: -30, y: 0 }, 300, 400)).toBe(Math.ceil(Math.hypot(330, 400)));
  });
});

describe('circleKeyframes', () => {
  it('expands the clip circle from the origin and recedes the old snapshot', () => {
    const frames = circleKeyframes({ x: 12, y: 34 }, 500);
    expect(frames.reveal).toEqual([
      { clipPath: 'circle(0px at 12px 34px)' },
      { clipPath: 'circle(500px at 12px 34px)' },
    ]);
    expect(frames.recede.at(-1)?.transform).toBe(`scale(${CIRCLE_OLD_SCALE})`);
    expect(frames.ring[0].transform).toBe('scale(0)');
    expect(frames.ring.at(-1)?.transform).toBe('scale(1)');
  });

  it('only animates compositor-friendly properties', () => {
    const frames = circleKeyframes({ x: 0, y: 0 }, 10);
    const allowed = new Set(['clipPath', 'transform', 'opacity', 'filter', 'offset']);
    for (const frame of [...frames.reveal, ...frames.recede, ...frames.ring, ...frames.echoRing, ...frames.flare]) {
      for (const key of Object.keys(frame)) expect(allowed.has(key)).toBe(true);
    }
  });
});

describe('circle animator', () => {
  const calls: AnimateCall[] = [];
  let uninstall: () => void = () => undefined;

  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query })));
    (document as unknown as DocWithVT).startViewTransition = vi.fn((update: () => void) => {
      update();
      const done = Promise.resolve();
      return { updateCallbackDone: done, ready: done, finished: done, skipTransition: vi.fn() };
    });
    calls.length = 0;
    // jsdom 未实现 Web Animations；补一个占位以便 spyOn。
    if (typeof Element.prototype.animate !== 'function') {
      Object.defineProperty(Element.prototype, 'animate', { value: () => undefined, configurable: true, writable: true });
    }
    vi.spyOn(Element.prototype, 'animate' as never).mockImplementation(function (
      this: Element,
      keyframes: Keyframe[],
      options: KeyframeAnimationOptions
    ) {
      calls.push({ target: this, keyframes, options });
      return { finished: Promise.resolve(), cancel: vi.fn() } as unknown as Animation;
    } as never);
    uninstall = installCircleTransition();
  });

  afterEach(() => {
    uninstall();
    delete (document as unknown as DocWithVT).startViewTransition;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('drives both root snapshots and the layered FX rings/flare within 680 ms, then cleans up', async () => {
    const commit = vi.fn();
    const handle = runThemeTransition({ kind: 'circle', origin: { x: 40, y: 60 }, commit });
    expect(await handle.finished).toBe('animated');
    expect(commit).toHaveBeenCalledTimes(1);

    const pseudo = calls.map((call) => call.options.pseudoElement ?? null);
    expect(pseudo).toEqual(['::view-transition-new(root)', '::view-transition-old(root)', null, null, null]);
    expect(calls[0].options.duration).toBe(CIRCLE_TRANSITION.durationMs);
    expect(calls[1].options.duration).toBe(CIRCLE_TRANSITION.durationMs);
    expect(calls[2].options.duration).toBe(CIRCLE_TRANSITION.durationMs);
    expect(calls[3].options.duration).toBe(CIRCLE_TRANSITION.durationMs);
    expect(Number(calls[4].options.duration)).toBeLessThanOrEqual(CIRCLE_TRANSITION.durationMs);
    expect(calls[0].target).toBe(document.documentElement);
    expect((calls[2].target as HTMLElement).className).toBe('theme-fx-ring');
    expect((calls[3].target as HTMLElement).className).toBe('theme-fx-ring-echo');
    expect((calls[4].target as HTMLElement).className).toBe('theme-fx-flare');

    expect(document.getElementById(FX_LAYER_ID)?.childElementCount ?? 0).toBe(0);
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });
});
