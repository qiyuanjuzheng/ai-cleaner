import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GHOST_DOME, GHOST_MASK_IMAGE, GHOST_VIEWBOX } from '../components/decorations/ghost';
import {
  BAT_COUNT,
  batFlights,
  dawnKeyframes,
  ghostCoverWidth,
  ghostMaskGeometry,
  installKiroweenTransitions,
  phaseTiming,
  summonKeyframes,
} from './kiroweenTransitions';
import { DAWN_TRANSITION, FX_LAYER_ID, SUMMON_TRANSITION, runThemeTransition } from './themeTransition';

type DocWithVT = { startViewTransition?: unknown };
type AnimateCall = { target: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions };

const ALLOWED_KEYS = new Set([
  'transform',
  'opacity',
  'filter',
  'offset',
  'maskImage',
  'maskSize',
  'maskPosition',
  'maskRepeat',
  'webkitMaskImage',
  'webkitMaskSize',
  'webkitMaskPosition',
  'webkitMaskRepeat',
]);

describe('ghost mask geometry', () => {
  it('grows the dome until it covers the viewport diagonal', () => {
    const viewport = { width: 1020, height: 660 };
    const width = ghostCoverWidth(viewport);
    const domeRadius = (width * GHOST_DOME.r) / GHOST_VIEWBOX.width;
    expect(domeRadius).toBeGreaterThanOrEqual(Math.hypot(1020, 660) / 2);
  });

  it('places the dome centre on the given point', () => {
    const { size, position } = ghostMaskGeometry({ x: 500, y: 300 }, 200);
    expect(size).toBe(`200px ${GHOST_VIEWBOX.height * 2}px`);
    expect(position).toBe(`${500 - GHOST_DOME.cx * 2}px ${300 - GHOST_DOME.cy * 2}px`);
  });
});

describe('keyframes', () => {
  const viewport = { width: 1000, height: 600 };

  it('summon flies from the origin to the centre and masks the new snapshot with the solid ghost', () => {
    const frames = summonKeyframes({ x: 900, y: 20 }, viewport);
    expect(frames.flight[0].transform).toContain('translate(400px, -280px)');
    expect(frames.flight.at(-1)?.transform).toContain('translate(0px, 0px)');
    expect(frames.engulf[0].maskImage).toBe(GHOST_MASK_IMAGE);
    expect(frames.engulf[0].webkitMaskImage).toBe(GHOST_MASK_IMAGE);
    expect(frames.engulf.at(-1)?.maskSize).toContain(`${ghostCoverWidth(viewport)}px`);
  });

  it('dawn wipes from fully hidden to fully revealed', () => {
    const frames = dawnKeyframes(viewport, 80);
    expect(frames.wipe[0].maskPosition).toBe('0px -680px');
    expect(frames.wipe.at(-1)?.maskPosition).toBe('0px 0px');
    expect(frames.vanish.at(-1)).toEqual({ transform: 'scale(0)', opacity: 0 });
  });

  it('only animates the motion whitelist', () => {
    const summon = summonKeyframes({ x: 0, y: 0 }, viewport);
    const dawn = dawnKeyframes(viewport);
    const bats = batFlights(viewport, phaseTiming(SUMMON_TRANSITION, 'bats')).flatMap((bat) => bat.keyframes);
    for (const frame of [...summon.flicker, ...summon.flight, ...summon.engulf, ...dawn.vanish, ...dawn.wipe, ...dawn.sunline, ...bats]) {
      for (const key of Object.keys(frame)) expect(ALLOWED_KEYS.has(key)).toBe(true);
    }
  });

  it('keeps every bat flight within the bats phase', () => {
    const phase = phaseTiming(SUMMON_TRANSITION, 'bats');
    const flights = batFlights(viewport, phase);
    expect(flights.length).toBeGreaterThanOrEqual(6);
    expect(flights.length).toBeLessThanOrEqual(8);
    for (const flight of flights) {
      expect(flight.delay).toBeGreaterThanOrEqual(phase.delay);
      expect(flight.delay + flight.duration).toBeLessThanOrEqual(phase.delay + phase.duration + 1e-9);
    }
  });
});

describe('summon and dawn animators', () => {
  const calls: AnimateCall[] = [];
  let uninstall: () => void = () => undefined;

  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: false, media: query })));
    vi.stubGlobal('CSS', { supports: () => true });
    (document as unknown as DocWithVT).startViewTransition = vi.fn((update: () => void) => {
      update();
      const done = Promise.resolve();
      return { updateCallbackDone: done, ready: done, finished: done, skipTransition: vi.fn() };
    });
    calls.length = 0;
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
    uninstall = installKiroweenTransitions();
  });

  afterEach(() => {
    uninstall();
    delete (document as unknown as DocWithVT).startViewTransition;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const timingOf = (call: AnimateCall) => ({ delay: call.options.delay, duration: call.options.duration });

  it('summon times old/fx/new animations from the phase data and cleans up', async () => {
    const commit = vi.fn();
    const handle = runThemeTransition({ kind: 'summon', origin: { x: 30, y: 40 }, commit });
    expect(await handle.finished).toBe('animated');
    expect(commit).toHaveBeenCalledTimes(1);

    const old = calls.filter((call) => call.options.pseudoElement === '::view-transition-old(root)');
    const fresh = calls.filter((call) => call.options.pseudoElement === '::view-transition-new(root)');
    expect(old.map(timingOf)).toEqual([phaseTiming(SUMMON_TRANSITION, 'flicker')]);
    expect(fresh.map(timingOf)).toEqual([phaseTiming(SUMMON_TRANSITION, 'engulf')]);

    const ghost = calls.filter((call) => (call.target as HTMLElement).className === 'theme-fx-ghost');
    expect(timingOf(ghost[0])).toEqual(phaseTiming(SUMMON_TRANSITION, 'flight'));
    expect(calls.filter((call) => (call.target as HTMLElement).className === 'theme-fx-bat')).toHaveLength(BAT_COUNT);

    for (const call of calls) {
      expect((call.options.delay ?? 0) + Number(call.options.duration)).toBeLessThanOrEqual(SUMMON_TRANSITION.durationMs);
    }
    expect(document.getElementById(FX_LAYER_ID)?.childElementCount ?? 0).toBe(0);
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });

  it('dawn finishes the vanish before the wipe starts and cleans up', async () => {
    const handle = runThemeTransition({ kind: 'dawn', commit: vi.fn() });
    expect(await handle.finished).toBe('animated');

    const vanish = calls.find((call) => (call.target as HTMLElement).className === 'theme-fx-ghost');
    const wipe = calls.find((call) => call.options.pseudoElement === '::view-transition-new(root)');
    const sunline = calls.find((call) => (call.target as HTMLElement).className === 'theme-fx-sunline');
    expect(timingOf(vanish!)).toEqual(phaseTiming(DAWN_TRANSITION, 'vanish'));
    expect(timingOf(wipe!)).toEqual(phaseTiming(DAWN_TRANSITION, 'wipe'));
    expect(timingOf(sunline!)).toEqual(phaseTiming(DAWN_TRANSITION, 'wipe'));
    expect(Number(vanish!.options.delay) + Number(vanish!.options.duration)).toBeLessThanOrEqual(Number(wipe!.options.delay));

    expect(document.getElementById(FX_LAYER_ID)?.childElementCount ?? 0).toBe(0);
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });

  it('throws on a missing phase so the runtime treats it as an execution error', () => {
    expect(() => phaseTiming({ ...DAWN_TRANSITION, phases: [] }, 'wipe')).toThrow();
  });
});
