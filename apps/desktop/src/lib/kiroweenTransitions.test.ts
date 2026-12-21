import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  KIRO_MARK_BODY_PATH,
  KIRO_MARK_DOME,
  KIRO_MARK_EYES,
  KIRO_MARK_MASK_IMAGE,
  KIRO_MARK_VIEWBOX,
} from '../components/decorations/ghost';
import {
  BAT_COUNT,
  batFlights,
  dawnKeyframes,
  GHOST_HALO_SCALE,
  GHOST_LAUNCH_SCALE,
  GHOST_SPRITE_WIDTH,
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
    const domeRadius = (width * KIRO_MARK_DOME.r) / KIRO_MARK_VIEWBOX.width;
    expect(domeRadius).toBeGreaterThanOrEqual(Math.hypot(1020, 660) / 2);
  });

  it('places the dome centre on the given point', () => {
    const { size, position } = ghostMaskGeometry({ x: 500, y: 300 }, 200);
    const scale = 200 / KIRO_MARK_VIEWBOX.width;
    expect(size).toBe(`200px ${KIRO_MARK_VIEWBOX.height * scale}px`);
    expect(position).toBe(
      `${500 - (KIRO_MARK_DOME.cx - KIRO_MARK_VIEWBOX.x) * scale}px ${300 - (KIRO_MARK_DOME.cy - KIRO_MARK_VIEWBOX.y) * scale}px`,
    );
  });
});

describe('keyframes', () => {
  const viewport = { width: 1000, height: 600 };

  it('summon flies from the origin to the centre, the new-snapshot mask tracks the sprite, then engulfs', () => {
    const origin = { x: 900, y: 20 };
    const frames = summonKeyframes(origin, viewport);
    const center = { x: 500, y: 300 };
    const home = ghostMaskGeometry(center, GHOST_SPRITE_WIDTH).position.split(' ').map(Number.parseFloat);
    const launch = ghostMaskGeometry(origin, GHOST_SPRITE_WIDTH * GHOST_LAUNCH_SCALE).position.split(' ').map(Number.parseFloat);
    expect(frames.flight[0].transform).toBe(
      `translate(${launch[0] - home[0]}px, ${launch[1] - home[1]}px) scale(${GHOST_LAUNCH_SCALE})`,
    );
    expect(frames.flight.at(-1)?.transform).toBe('translate(0px, 0px) scale(1)');
    // 遮罩与精灵同一套几何：每个关键帧遮罩都以精灵的幽灵中心为中心，只大一圈光晕。
    expect(frames.track.map((frame) => frame.offset)).toEqual(frames.flight.map((frame) => frame.offset));
    expect(frames.track[0].maskImage).toBe(KIRO_MARK_MASK_IMAGE);
    expect(frames.track[0].webkitMaskImage).toBe(KIRO_MARK_MASK_IMAGE);
    const launchMask = ghostMaskGeometry(origin, GHOST_SPRITE_WIDTH * GHOST_LAUNCH_SCALE * GHOST_HALO_SCALE);
    expect(frames.track[0].maskSize).toBe(launchMask.size);
    expect(frames.track[0].maskPosition).toBe(launchMask.position);
    expect(frames.engulf[0].maskImage).toBe(KIRO_MARK_MASK_IMAGE);
    expect(frames.engulf[0].maskSize).toBe(frames.track.at(-1)?.maskSize);
    expect(frames.engulf.at(-1)?.maskSize).toContain(`${ghostCoverWidth(viewport)}px`);
  });
  it('keeps the old snapshot at steady brightness without strobing flashes', () => {
    const { flicker } = summonKeyframes({ x: 0, y: 0 }, viewport);
    expect(flicker[0].filter).toBe('brightness(1)');
    expect(flicker.at(-1)?.filter).toBe('brightness(1)');
    for (const frame of flicker) {
      expect(frame.filter).toBe('brightness(1)');
    }
  });
  it('dawn wipes from fully hidden to fully revealed', () => {
    const frames = dawnKeyframes(viewport, 80);
    expect(frames.wipe[0].maskPosition).toBe('0px -680px');
    expect(frames.wipe.at(-1)?.maskPosition).toBe('0px 0px');
    expect(frames.vanish.at(-1)?.opacity).toBe(0);
    expect(String(frames.vanish.at(-1)?.transform)).toContain('scale(0)');
  });

  it('only animates the motion whitelist', () => {
    const summon = summonKeyframes({ x: 0, y: 0 }, viewport);
    const dawn = dawnKeyframes(viewport);
    const bats = batFlights(viewport, phaseTiming(SUMMON_TRANSITION, 'bats')).flatMap((bat) => bat.keyframes);
    for (const frame of [
      ...summon.flicker,
      ...summon.flight,
      ...summon.track,
      ...summon.engulf,
      ...dawn.vanish,
      ...dawn.wipe,
      ...dawn.sunline,
      ...dawn.dawnWash,
      ...bats,
    ]) {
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
    // 新快照：飞行阶段遮罩跟随精灵，之后吞没。
    expect(fresh.map(timingOf)).toEqual([phaseTiming(SUMMON_TRANSITION, 'flight'), phaseTiming(SUMMON_TRANSITION, 'engulf')]);
    // 闪烁不保持变暗：不向前填充。
    expect(old[0].options.fill ?? 'none').toBe('none');

    const ghost = calls.filter((call) => (call.target as HTMLElement).className === 'theme-fx-ghost');
    expect(timingOf(ghost[0])).toEqual(phaseTiming(SUMMON_TRANSITION, 'flight'));
    // 飞行精灵用官方 Kiro 幽灵：白色身体路径加两只眼睛。
    const spriteSvg = (ghost[0].target as HTMLElement).innerHTML;
    expect(spriteSvg).toContain(KIRO_MARK_BODY_PATH);
    for (const eye of KIRO_MARK_EYES) expect(spriteSvg).toContain(eye);
    expect(spriteSvg).toContain(`viewBox="${KIRO_MARK_VIEWBOX.x} ${KIRO_MARK_VIEWBOX.y} ${KIRO_MARK_VIEWBOX.width} ${KIRO_MARK_VIEWBOX.height}"`);
    expect(calls.filter((call) => (call.target as HTMLElement).className === 'theme-fx-bat')).toHaveLength(BAT_COUNT);

    for (const call of calls) {
      expect((call.options.delay ?? 0) + Number(call.options.duration)).toBeLessThanOrEqual(SUMMON_TRANSITION.durationMs);
    }
    expect(document.getElementById(FX_LAYER_ID)?.childElementCount ?? 0).toBe(0);
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });

  it('positions the summon halo without inline style markup', async () => {
    const assignMarkup = vi.spyOn(Element.prototype, 'innerHTML', 'set');
    const handle = runThemeTransition({ kind: 'summon', origin: { x: 30, y: 40 }, commit: vi.fn() });
    expect(await handle.finished).toBe('animated');

    const sprite = calls.find(({ target }) => target.classList.contains('theme-fx-ghost'))!.target;
    const halo = sprite.querySelector<HTMLElement>('.theme-fx-ghost-halo')!;
    expect(parseFloat(halo.style.left)).toBeCloseTo(-11.83);
    expect(parseFloat(halo.style.top)).toBeCloseTo(-11.96);
    expect(halo.style.width).toBe('122%');
    expect(halo.style.height).toBe('122%');
    for (const [markup] of assignMarkup.mock.calls) {
      expect(markup).not.toMatch(/\bstyle\s*=/i);
    }
  });

  it.each([64, 108])('summon stays at the destination Kiro (%ipx SVG)', async (width) => {
    const ghost = document.createElement('div');
    ghost.className = 'kw-hero-ghost';
    ghost.innerHTML = '<svg class="kw-ghost-svg"></svg>';
    const svg = ghost.querySelector('svg')!;
    const x = 420;
    const y = 180;
    const height = width * 1.2;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(x, y, width, height));

    try {
      const handle = runThemeTransition({
        kind: 'summon',
        origin: { x: 900, y: 20 },
        commit: () => document.body.appendChild(ghost),
      });
      expect(await handle.finished).toBe('animated');

      const flight = calls.find((call) => (call.target as HTMLElement).className === 'theme-fx-ghost')!;
      const sprite = flight.target as HTMLElement;
      const svgScale = height / KIRO_MARK_VIEWBOX.height;
      const spriteWidth = KIRO_MARK_VIEWBOX.width * svgScale;
      const left = x + (width - spriteWidth) / 2;
      expect(parseFloat(sprite.style.left)).toBeCloseTo(left);
      expect(parseFloat(sprite.style.top)).toBeCloseTo(y);
      expect(parseFloat(sprite.style.width)).toBeCloseTo(spriteWidth);

      expect(calls.filter((call) => call.target === sprite).flatMap((call) => call.keyframes)).toEqual([{ opacity: 1 }, { opacity: 0 }]);
      expect(sprite.style.transform).toBe('');
      expect(calls.some((call) => call.target.parentElement === sprite)).toBe(false);

      const incoming = calls.filter((call) => call.options.pseudoElement === '::view-transition-new(root)');
      const fadeIn = incoming.find((call) => call.keyframes[0].opacity === 0)!;
      const fadeOut = calls.find((call) => call.options.pseudoElement === '::view-transition-old(kiroween-scan-broom)')!;
      expect(fadeIn?.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
      expect(fadeOut?.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
      expect(timingOf(fadeIn)).toEqual({ delay: 0, duration: 160 });
      expect(timingOf(fadeOut)).toEqual(timingOf(fadeIn));
      expect(fadeOut.options.fill).toBe('both');

      const masks = incoming.filter((call) => call.keyframes[0].maskSize);
      expect(timingOf(masks[0])).toEqual(timingOf(fadeIn));
      expect(masks[1].options.delay).toBe(160);
      const wave = calls.find((call) => (call.target as HTMLElement).className === 'theme-fx-summon-wave');
      expect(wave?.options.delay).toBe(160);
      expect(parseFloat(String(masks[0].keyframes[0].maskSize))).toBeCloseTo(spriteWidth * GHOST_HALO_SCALE);
      const anchor = {
        x: left + (KIRO_MARK_DOME.cx - KIRO_MARK_VIEWBOX.x) * svgScale,
        y: y + (KIRO_MARK_DOME.cy - KIRO_MARK_VIEWBOX.y) * svgScale,
      };
      for (const { keyframes } of masks) {
        for (const frame of keyframes) {
          const size = parseFloat(String(frame.maskSize));
          const expected = ghostMaskGeometry(anchor, size);
          const [maskX, maskY] = String(frame.maskPosition).split(' ').map(parseFloat);
          const [expectedX, expectedY] = expected.position.split(' ').map(parseFloat);
          expect(maskX).toBeCloseTo(expectedX);
          expect(maskY).toBeCloseTo(expectedY);
        }
      }
      const finalMaskWidth = parseFloat(String(masks[1].keyframes.at(-1)?.maskSize));
      const farthestCorner = Math.hypot(Math.max(anchor.x, innerWidth - anchor.x), Math.max(anchor.y, innerHeight - anchor.y));
      expect(finalMaskWidth * KIRO_MARK_DOME.r / KIRO_MARK_VIEWBOX.width).toBeGreaterThanOrEqual(farthestCorner);
    } finally {
      ghost.remove();
    }
  });

  it('dawn finishes the vanish before the wipe starts and cleans up', async () => {
    const handle = runThemeTransition({ kind: 'dawn', commit: vi.fn() });
    expect(await handle.finished).toBe('animated');

    const vanish = calls.find((call) => call.options.pseudoElement === '::view-transition-old(kiroween-scan-ghost)');
    expect(vanish?.target).toBe(document.documentElement);
    expect(vanish?.keyframes[0]).toMatchObject({ transform: 'translateY(0px) rotate(0deg) scale(1)', opacity: 1 });
    expect(calls.some((call) => (call.target as HTMLElement).className === 'theme-fx-ghost')).toBe(false);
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
