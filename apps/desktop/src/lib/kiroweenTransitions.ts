/**
 * Kiroween 的进入（summon）与离开（dawn）过渡（需求 8.3、8.4、8.13、13.7）。
 *
 * summon（SUMMON_TRANSITION，1400 ms）：
 * - flicker：旧快照亮度闪烁后变暗；
 * - flight：FX 层中的幽灵精灵从触发按钮（origin）沿弧线飞到视口中心；
 * - engulf：新快照以实心幽灵为 `mask-image`，`mask-size` 从精灵大小放大到圆顶覆盖视口对角线；
 * - bats（并行）：6–8 只小蝙蝠从屏幕边缘向外散开。
 *
 * dawn（DAWN_TRANSITION，950 ms）：
 * - vanish：幽灵精灵缩小并淡出；
 * - wipe：新快照的线性渐变遮罩自上而下推进，FX 层的日光线贴着遮罩边缘移动。
 *   vanish 在 wipe 开始前结束，由编排数据与 `validatePhases` 保证（8.13）。
 *
 * 所有时间取自阶段数据（`delay = start`，`duration = end - start`），不写死数值。
 * 只动画 `transform`、`opacity`、`mask` / `-webkit-mask` 与 `filter`（仅闪烁）（需求 9.13）。
 */
import { batSvgMarkup } from '../components/decorations/bat';
import { GHOST_DOME, GHOST_MASK_IMAGE, GHOST_VIEWBOX, ghostSvgMarkup } from '../components/decorations/ghost';
import {
  registerTransitionAnimator,
  type TransitionAnimator,
  type TransitionAnimatorContext,
  type TransitionOrigin,
  type TransitionSpec,
} from './themeTransition';

/** 幽灵精灵飞到中心后的宽度（px），也是 engulf 遮罩的初始宽度。 */
export const GHOST_SPRITE_WIDTH = 96;
/** 精灵从按钮起飞时的缩放。 */
export const GHOST_LAUNCH_SCALE = 0.35;
/** 散开的蝙蝠数量（需求 8.3：6–8 只）。 */
export const BAT_COUNT = 7;
/** dawn 擦除边缘的羽化高度（px）。 */
export const DAWN_FEATHER = 80;

const NEW_SNAPSHOT = '::view-transition-new(root)';
const OLD_SNAPSHOT = '::view-transition-old(root)';

export interface PhaseTiming {
  delay: number;
  duration: number;
}

/** 取阶段时间；阶段缺失视为编排错误（需求 8.11）。 */
export function phaseTiming(spec: TransitionSpec, name: string): PhaseTiming {
  const phase = spec.phases.find((entry) => entry.name === name);
  if (!phase) throw new Error(`${spec.kind} transition has no "${name}" phase`);
  return { delay: phase.start, duration: phase.end - phase.start };
}

interface Viewport {
  width: number;
  height: number;
}

function viewportOf(root: HTMLElement): Viewport {
  const win = root.ownerDocument.defaultView;
  return { width: win?.innerWidth ?? root.clientWidth, height: win?.innerHeight ?? root.clientHeight };
}

/**
 * 遮罩宽度：圆顶半径（宽度的 `r / viewBox.width`）不小于视口中心到角的距离，
 * 即圆顶覆盖视口对角线。
 */
export function ghostCoverWidth(viewport: Viewport): number {
  const halfDiagonal = Math.hypot(viewport.width, viewport.height) / 2;
  return Math.ceil((halfDiagonal * GHOST_VIEWBOX.width) / GHOST_DOME.r) + 2;
}

/** 让圆顶圆心落在 `center` 的遮罩尺寸与位置。 */
export function ghostMaskGeometry(center: TransitionOrigin, width: number): { size: string; position: string } {
  const scale = width / GHOST_VIEWBOX.width;
  const height = GHOST_VIEWBOX.height * scale;
  const x = center.x - GHOST_DOME.cx * scale;
  const y = center.y - GHOST_DOME.cy * scale;
  return { size: `${width}px ${height}px`, position: `${x}px ${y}px` };
}

function maskFrame(image: string, size: string, position: string): Keyframe {
  return {
    maskImage: image,
    maskSize: size,
    maskPosition: position,
    maskRepeat: 'no-repeat',
    webkitMaskImage: image,
    webkitMaskSize: size,
    webkitMaskPosition: position,
    webkitMaskRepeat: 'no-repeat',
  } as Keyframe;
}

export interface SummonKeyframes {
  flicker: Keyframe[];
  flight: Keyframe[];
  engulf: Keyframe[];
}

/** summon 的关键帧；纯函数。`center` 为视口中心。 */
export function summonKeyframes(origin: TransitionOrigin, viewport: Viewport): SummonKeyframes {
  const center = { x: viewport.width / 2, y: viewport.height / 2 };
  const dx = origin.x - center.x;
  const dy = origin.y - center.y;
  const start = ghostMaskGeometry(center, GHOST_SPRITE_WIDTH);
  const end = ghostMaskGeometry(center, ghostCoverWidth(viewport));
  return {
    flicker: [
      { filter: 'brightness(1)', offset: 0 },
      { filter: 'brightness(0.35)', offset: 0.25 },
      { filter: 'brightness(1.08)', offset: 0.5 },
      { filter: 'brightness(0.3)', offset: 0.75 },
      { filter: 'brightness(0.55)', offset: 1 },
    ],
    flight: [
      { transform: `translate(${dx}px, ${dy}px) scale(${GHOST_LAUNCH_SCALE}) rotate(-12deg)`, opacity: 0, offset: 0 },
      { transform: `translate(${dx * 0.45}px, ${dy * 0.45 - 48}px) scale(0.7) rotate(6deg)`, opacity: 1, offset: 0.5 },
      { transform: 'translate(0px, 0px) scale(1) rotate(0deg)', opacity: 1, offset: 1 },
    ],
    engulf: [maskFrame(GHOST_MASK_IMAGE, start.size, start.position), maskFrame(GHOST_MASK_IMAGE, end.size, end.position)],
  };
}

/** 从中心沿 `angle` 方向到视口边界的距离。 */
function distanceToEdge(angle: number, viewport: Viewport): number {
  const hw = viewport.width / 2;
  const hh = viewport.height / 2;
  const cos = Math.abs(Math.cos(angle));
  const sin = Math.abs(Math.sin(angle));
  return Math.min(cos > 1e-6 ? hw / cos : Infinity, sin > 1e-6 ? hh / sin : Infinity);
}

export interface BatFlight {
  keyframes: Keyframe[];
  delay: number;
  duration: number;
}

/** 蝙蝠从边缘附近向外飞出视口；每只错开起飞，全部落在 bats 阶段内。 */
export function batFlights(viewport: Viewport, phase: PhaseTiming, count = BAT_COUNT): BatFlight[] {
  const duration = phase.duration * 0.75;
  const spread = phase.duration - duration;
  return Array.from({ length: count }, (_, index) => {
    const angle = (index / count) * Math.PI * 2 + 0.4;
    const edge = distanceToEdge(angle, viewport);
    const from = edge * 0.82;
    const to = edge + 80;
    const point = (r: number) => `${Math.cos(angle) * r}px, ${Math.sin(angle) * r}px`;
    const mid = (from + to) / 2;
    return {
      delay: phase.delay + (count > 1 ? (spread * index) / (count - 1) : 0),
      duration,
      keyframes: [
        { transform: `translate(${point(from)}) scale(0.6, 0.6)`, opacity: 0, offset: 0 },
        { transform: `translate(${point((from + mid) / 2)}) scale(0.9, 0.5)`, opacity: 1, offset: 0.25 },
        { transform: `translate(${point(mid)}) scale(1, 1)`, opacity: 1, offset: 0.5 },
        { transform: `translate(${point((mid + to) / 2)}) scale(1, 0.5)`, opacity: 1, offset: 0.75 },
        { transform: `translate(${point(to)}) scale(1.1, 1.1)`, opacity: 0, offset: 1 },
      ],
    };
  });
}

export interface DawnKeyframes {
  vanish: Keyframe[];
  wipe: Keyframe[];
  sunline: Keyframe[];
}

/** dawn 的关键帧；纯函数。遮罩为高 H + F 的渐变，从视口上方整段推入。 */
export function dawnKeyframes(viewport: Viewport, feather = DAWN_FEATHER): DawnKeyframes {
  const h = viewport.height;
  const image = `linear-gradient(to bottom, black 0px, black ${h}px, transparent ${h + feather}px)`;
  const size = `100% ${h + feather}px`;
  return {
    vanish: [
      { transform: 'scale(1)', opacity: 1 },
      { transform: 'scale(0)', opacity: 0 },
    ],
    wipe: [maskFrame(image, size, `0px ${-(h + feather)}px`), maskFrame(image, size, '0px 0px')],
    // 日光线贴着羽化区中线：从 -F/2 移到 H + F/2。
    sunline: [
      { transform: `translateY(${-feather / 2}px)`, opacity: 1, offset: 0 },
      { transform: `translateY(${-feather / 2 + 0.9 * (h + feather)}px)`, opacity: 1, offset: 0.9 },
      { transform: `translateY(${h + feather / 2}px)`, opacity: 0, offset: 1 },
    ],
  };
}

function createSprite(ctx: TransitionAnimatorContext, center: TransitionOrigin): HTMLElement {
  const doc = ctx.root.ownerDocument;
  const sprite = doc.createElement('div');
  sprite.className = 'theme-fx-ghost';
  const width = GHOST_SPRITE_WIDTH;
  const scale = width / GHOST_VIEWBOX.width;
  // 圆顶圆心对准中心，与 engulf 遮罩起点重合。
  sprite.style.left = `${center.x - GHOST_DOME.cx * scale}px`;
  sprite.style.top = `${center.y - GHOST_DOME.cy * scale}px`;
  sprite.style.width = `${width}px`;
  sprite.style.height = `${GHOST_VIEWBOX.height * scale}px`;
  sprite.innerHTML = ghostSvgMarkup();
  ctx.fx.appendChild(sprite);
  return sprite;
}

async function settle(ctx: TransitionAnimatorContext, animations: Animation[]): Promise<void> {
  try {
    await Promise.all(animations.map((animation) => animation.finished));
  } catch (error) {
    // 被打断时动画被取消，finished 以 AbortError reject，属于正常结束。
    if (!ctx.signal.aborted) throw error;
  }
}

const SUMMON_EASE = 'cubic-bezier(0.65, 0, 0.35, 1)';
const ENGULF_EASE = 'cubic-bezier(0.7, 0, 0.84, 0)';

/** summon animator：在 View Transition `ready` 之后调用。 */
export const summonAnimator: TransitionAnimator = async (ctx) => {
  const { root, spec, origin, track } = ctx;
  const viewport = viewportOf(root);
  const center = { x: viewport.width / 2, y: viewport.height / 2 };
  const flicker = phaseTiming(spec, 'flicker');
  const flight = phaseTiming(spec, 'flight');
  const engulf = phaseTiming(spec, 'engulf');
  const bats = phaseTiming(spec, 'bats');
  const frames = summonKeyframes(origin, viewport);

  const sprite = createSprite(ctx, center);
  const animations: Animation[] = [
    track(root.animate(frames.flicker, { ...flicker, easing: 'linear', fill: 'forwards', pseudoElement: OLD_SNAPSHOT })),
    track(sprite.animate(frames.flight, { ...flight, easing: SUMMON_EASE, fill: 'both' })),
    // 精灵在吞没开始后迅速淡出，由放大的遮罩接替。
    track(sprite.animate([{ opacity: 1 }, { opacity: 0 }], {
      delay: engulf.delay,
      duration: engulf.duration * 0.3,
      easing: 'ease-out',
      fill: 'forwards',
    })),
    // fill: 'both' 让新快照在 engulf 之前保持为精灵大小的遮罩，旧快照可见。
    track(root.animate(frames.engulf, { ...engulf, easing: ENGULF_EASE, fill: 'both', pseudoElement: NEW_SNAPSHOT })),
  ];

  for (const flightOfBat of batFlights(viewport, bats)) {
    const bat = root.ownerDocument.createElement('div');
    bat.className = 'theme-fx-bat';
    bat.style.left = `${center.x}px`;
    bat.style.top = `${center.y}px`;
    bat.innerHTML = batSvgMarkup();
    ctx.fx.appendChild(bat);
    animations.push(track(bat.animate(flightOfBat.keyframes, {
      delay: flightOfBat.delay,
      duration: flightOfBat.duration,
      easing: 'ease-out',
      fill: 'both',
    })));
  }

  await settle(ctx, animations);
};

/** dawn animator：在 View Transition `ready` 之后调用。 */
export const dawnAnimator: TransitionAnimator = async (ctx) => {
  const { root, spec, track } = ctx;
  const viewport = viewportOf(root);
  const center = { x: viewport.width / 2, y: viewport.height / 2 };
  const vanish = phaseTiming(spec, 'vanish');
  const wipe = phaseTiming(spec, 'wipe');
  const frames = dawnKeyframes(viewport);

  const sprite = createSprite(ctx, center);
  const sunline = root.ownerDocument.createElement('div');
  sunline.className = 'theme-fx-sunline';
  ctx.fx.appendChild(sunline);

  const animations = [
    track(sprite.animate(frames.vanish, { ...vanish, easing: 'cubic-bezier(0.3, 0, 0.8, 0.15)', fill: 'forwards' })),
    // fill: 'both' 让新快照在 vanish 期间完全被遮住。
    track(root.animate(frames.wipe, { ...wipe, easing: SUMMON_EASE, fill: 'both', pseudoElement: NEW_SNAPSHOT })),
    track(sunline.animate(frames.sunline, { ...wipe, easing: SUMMON_EASE, fill: 'both' })),
  ];

  await settle(ctx, animations);
};

/** 注册 summon 与 dawn animator，返回注销函数。在应用入口调用一次。 */
export function installKiroweenTransitions(): () => void {
  const offSummon = registerTransitionAnimator('summon', summonAnimator);
  const offDawn = registerTransitionAnimator('dawn', dawnAnimator);
  return () => {
    offSummon();
    offDawn();
  };
}
