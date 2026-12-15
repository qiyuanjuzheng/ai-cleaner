/**
 * Kiroween 的进入（summon）与离开（dawn）过渡（需求 8.3、8.4、8.13、13.7）。
 *
 * summon（SUMMON_TRANSITION，1400 ms）：
 * - flicker：旧快照亮度短促闪烁（约 120 ms，结束时恢复）；
 * - flight：扫描区有 Kiro 时与扫把原地交叉淡化；其他页面从触发处沿弧线飞到视口中心，新快照的同形遮罩跟随它；
 * - engulf：新快照以实心幽灵为 `mask-image`，从精灵所在位置放大到覆盖视口；
 * - bats（并行）：6–8 只小蝙蝠从屏幕边缘向外散开。
 *
 * dawn（DAWN_TRANSITION，950 ms）：
 * - vanish：扫描区原有幽灵的旧快照缩小并淡出；
 * - wipe：新快照的线性渐变遮罩自上而下推进，FX 层的日光线贴着遮罩边缘移动。
 *   vanish 在 wipe 开始前结束，由编排数据与 `validatePhases` 保证（8.13）。
 *
 * 所有时间取自阶段数据（`delay = start`，`duration = end - start`），不写死数值。
 * 只动画 `transform`、`opacity`、`mask` / `-webkit-mask` 与 `filter`（仅闪烁）（需求 9.13）。
 */
import { batSvgMarkup } from '../components/decorations/bat';
import {
  KIRO_MARK_DOME,
  KIRO_MARK_MASK_IMAGE,
  KIRO_MARK_VIEWBOX,
  kiroMarkSvgMarkup,
} from '../components/decorations/ghost';
import {
  registerTransitionAnimator,
  type TransitionAnimator,
  type TransitionAnimatorContext,
  type TransitionOrigin,
  type TransitionSpec,
} from './themeTransition';

/** 幽灵精灵飞到中心后的宽度（px），也是 engulf 遮罩的初始宽度。 */
export const GHOST_SPRITE_WIDTH = 112;
/** 飞行阶段遮罩相对精灵的放大倍数：多出的一圈由精灵背后的同形暗紫光晕底填满。 */
export const GHOST_HALO_SCALE = 1.22;
/** 精灵从按钮起飞时的缩放。 */
export const GHOST_LAUNCH_SCALE = 0.35;
/** 散开的蝙蝠数量（需求 8.3：6–8 只）。 */
export const BAT_COUNT = 7;
/** dawn 擦除边缘的羽化高度（px）。 */
export const DAWN_FEATHER = 80;

const NEW_SNAPSHOT = '::view-transition-new(root)';
const OLD_SNAPSHOT = '::view-transition-old(root)';
const OLD_SCAN_GHOST = '::view-transition-old(kiroween-scan-ghost)';
const OLD_SCAN_BROOM = '::view-transition-old(kiroween-scan-broom)';
const SCAN_HANDOFF_MS = 160;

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
 * 让遮罩的圆顶半径覆盖从展开原点到视口最远角的距离。
 */
export function ghostCoverWidth(
  viewport: Viewport,
  anchor = { x: viewport.width / 2, y: viewport.height / 2 },
): number {
  const farthestX = Math.max(anchor.x, viewport.width - anchor.x);
  const farthestY = Math.max(anchor.y, viewport.height - anchor.y);
  return Math.ceil((Math.hypot(farthestX, farthestY) * KIRO_MARK_VIEWBOX.width) / KIRO_MARK_DOME.r) + 2;
}

/** 让圆顶圆心落在 `center` 的遮罩尺寸与位置。 */
export function ghostMaskGeometry(center: TransitionOrigin, width: number): { size: string; position: string } {
  const scale = width / KIRO_MARK_VIEWBOX.width;
  const height = KIRO_MARK_VIEWBOX.height * scale;
  // 遮罩的 viewBox 原点在 (x, y)，圆心坐标需先减去它。
  const x = center.x - (KIRO_MARK_DOME.cx - KIRO_MARK_VIEWBOX.x) * scale;
  const y = center.y - (KIRO_MARK_DOME.cy - KIRO_MARK_VIEWBOX.y) * scale;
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
  /** 精灵（FX 层，`transform-origin: 0 0`）的飞行关键帧。 */
  flight: Keyframe[];
  /** 新快照的遮罩在飞行阶段紧跟精灵：遮罩内露出的正是新快照中实时绘制的白色精灵。 */
  track: Keyframe[];
  engulf: Keyframe[];
}
/** 飞行路径上的一个点：幽灵中心位置与相对 `GHOST_SPRITE_WIDTH` 的缩放。 */
interface FlightStop {
  x: number;
  y: number;
  scale: number;
  offset: number;
}
interface SummonAnchor {
  origin: TransitionOrigin;
  width: number;
}

function summonHeroAnchor(root: HTMLElement): SummonAnchor | undefined {
  const bounds = root.querySelector('.kw-hero-ghost .kw-ghost-svg')?.getBoundingClientRect();
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;

  // SVG 默认以 xMidYMid meet 缩放，遮罩则以圆顶中心为定位锚点。
  const scale = Math.min(bounds.width / KIRO_MARK_VIEWBOX.width, bounds.height / KIRO_MARK_VIEWBOX.height);
  return {
    origin: {
      x: bounds.x + bounds.width / 2 + (KIRO_MARK_DOME.cx - KIRO_MARK_VIEWBOX.x - KIRO_MARK_VIEWBOX.width / 2) * scale,
      y: bounds.y + bounds.height / 2 + (KIRO_MARK_DOME.cy - KIRO_MARK_VIEWBOX.y - KIRO_MARK_VIEWBOX.height / 2) * scale,
    },
    width: KIRO_MARK_VIEWBOX.width * scale,
  };
}

function flightStops(origin: TransitionOrigin, center: TransitionOrigin): FlightStop[] {
  const dx = origin.x - center.x;
  const dy = origin.y - center.y;
  return [
    { x: origin.x, y: origin.y, scale: GHOST_LAUNCH_SCALE, offset: 0 },
    // 弧线：先向上抬起再落向中心。
    { x: center.x + dx * 0.45, y: center.y + dy * 0.45 - 48, scale: 0.7, offset: 0.5 },
    { x: center.x, y: center.y, scale: 1, offset: 1 },
  ];
}
function parsePair(value: string): [number, number] {
  const [a, b] = value.split(' ').map((part) => Number.parseFloat(part));
  return [a, b];
}
/**
 * summon 的关键帧；纯函数。
 *
 * WebKit（WKWebView）不绘制 `view-transition-name` 子元素的 new 快照，命名的 FX 层在那里整层不可见，
 * 用户只能看到新快照的幽灵形遮罩里露出的深色 Kiroween 界面。因此 summon 的 FX 层不命名，精灵作为
 * 普通元素绘制在新快照（实时渲染）里，新快照的遮罩在飞行阶段逐帧跟着精灵走：
 * 精灵与遮罩用同一套几何（`ghostMaskGeometry`），线性插值下轮廓始终重合；遮罩比精灵大
 * `GHOST_HALO_SCALE` 倍，多出的一圈由精灵背后的光晕底填满。之后遮罩从中心放大吞没视口。
 */
export function summonKeyframes(
  origin: TransitionOrigin,
  viewport: Viewport,
  anchor?: SummonAnchor,
): SummonKeyframes {
  const center = anchor?.origin ?? { x: viewport.width / 2, y: viewport.height / 2 };
  const width = anchor?.width ?? GHOST_SPRITE_WIDTH;
  const home = parsePair(ghostMaskGeometry(center, width).position);
  const stops = anchor
    ? [{ ...center, scale: 1, offset: 0 }, { ...center, scale: 1, offset: 1 }]
    : flightStops(origin, center);
  const end = ghostMaskGeometry(center, ghostCoverWidth(viewport, center));
  const start = ghostMaskGeometry(center, width * GHOST_HALO_SCALE);
  return {
    // 保持旧快照亮度稳定，不做明暗双闪（避免观感像屏闪/卡顿），
    // 为幽灵在起点出现并蓄力起飞保留 120 ms 停顿。
    flicker: [
      { filter: 'brightness(1)', offset: 0 },
      { filter: 'brightness(1)', offset: 1 },
    ],
    flight: anchor ? [] : stops.map((stop) => {
      const [x, y] = parsePair(ghostMaskGeometry(stop, GHOST_SPRITE_WIDTH * stop.scale).position);
      return { transform: `translate(${x - home[0]}px, ${y - home[1]}px) scale(${stop.scale})`, offset: stop.offset };
    }),
    track: stops.map((stop) => {
      const { size, position } = ghostMaskGeometry(stop, width * stop.scale * GHOST_HALO_SCALE);
      return { ...maskFrame(KIRO_MARK_MASK_IMAGE, size, position), offset: stop.offset };
    }),
    engulf: [
      maskFrame(KIRO_MARK_MASK_IMAGE, start.size, start.position),
      maskFrame(KIRO_MARK_MASK_IMAGE, end.size, end.position),
    ],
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

/** 蝙蝠从边缘附近沿切线朝向向外飞出视口，带轻微波浪起伏与扇翅；每只错开起飞，全部落在 bats 阶段内。 */
export function batFlights(viewport: Viewport, phase: PhaseTiming, count = BAT_COUNT): BatFlight[] {
  const duration = phase.duration * 0.75;
  const spread = phase.duration - duration;
  return Array.from({ length: count }, (_, index) => {
    const angle = (index / count) * Math.PI * 2 + 0.4;
    const edge = distanceToEdge(angle, viewport);
    const from = edge * 0.82;
    const to = edge + 80;
    const perpX = -Math.sin(angle);
    const perpY = Math.cos(angle);
    const sway = (index % 2 === 0 ? 1 : -1) * 14;
    // 轻微倾角随行进方向倾斜，避免蝙蝠倒置（限制在 [-32°, 32°]）。
    const tiltDeg = Math.round(Math.sin(angle) * 26);
    const point = (r: number, wave = 0) =>
      `${(Math.cos(angle) * r + perpX * wave).toFixed(1)}px, ${(Math.sin(angle) * r + perpY * wave).toFixed(1)}px`;
    const mid = (from + to) / 2;
    return {
      delay: phase.delay + (count > 1 ? (spread * index) / (count - 1) : 0),
      duration,
      keyframes: [
        { transform: `translate(${point(from, 0)}) rotate(${tiltDeg - 8}deg) scale(0.6, 0.65)`, opacity: 0, offset: 0 },
        { transform: `translate(${point((from + mid) / 2, sway)}) rotate(${tiltDeg + 6}deg) scale(0.92, 0.46)`, opacity: 1, offset: 0.25 },
        { transform: `translate(${point(mid, -sway * 0.6)}) rotate(${tiltDeg - 5}deg) scale(1.04, 1.06)`, opacity: 1, offset: 0.5 },
        { transform: `translate(${point((mid + to) / 2, sway * 0.5)}) rotate(${tiltDeg + 5}deg) scale(1.02, 0.48)`, opacity: 1, offset: 0.75 },
        { transform: `translate(${point(to, 0)}) rotate(${tiltDeg}deg) scale(1.12, 1.05)`, opacity: 0, offset: 1 },
      ],
    };
  });
}

export interface DawnKeyframes {
  vanish: Keyframe[];
  wipe: Keyframe[];
  sunline: Keyframe[];
  dawnWash: Keyframe[];
}

/** dawn 的关键帧；纯函数。遮罩为高 H + F 的渐变，从视口上方整段推入。 */
export function dawnKeyframes(viewport: Viewport, feather = DAWN_FEATHER): DawnKeyframes {
  const h = viewport.height;
  const image = `linear-gradient(to bottom, black 0px, black ${h}px, transparent ${h + feather}px)`;
  const size = `100% ${h + feather}px`;
  return {
    vanish: [
      { transform: 'translateY(0px) rotate(0deg) scale(1)', opacity: 1, offset: 0 },
      { transform: 'translateY(-6px) rotate(-6deg) scale(1.06)', opacity: 0.95, offset: 0.28 },
      { transform: 'translateY(-16px) rotate(14deg) scale(0)', opacity: 0, offset: 1 },
    ],
    wipe: [maskFrame(image, size, `0px ${-(h + feather)}px`), maskFrame(image, size, '0px 0px')],
    // 日光线贴着羽化区中线：从 -F/2 移到 H + F/2。
    sunline: [
      { transform: `translateY(${-feather / 2}px)`, opacity: 1, offset: 0 },
      { transform: `translateY(${-feather / 2 + 0.9 * (h + feather)}px)`, opacity: 1, offset: 0.9 },
      { transform: `translateY(${h + feather / 2}px)`, opacity: 0, offset: 1 },
    ],
    // 尾随日光线的柔和晨光幕布，自上而下拂过视口。
    dawnWash: [
      { transform: `translateY(${-feather / 2}px)`, opacity: 0.85, offset: 0 },
      { transform: `translateY(${-feather / 2 + 0.88 * (h + feather)}px)`, opacity: 0.72, offset: 0.88 },
      { transform: `translateY(${h + feather / 2}px)`, opacity: 0, offset: 1 },
    ],
  };
}

/**
 * summon 精灵背后的光晕底：放大 `GHOST_HALO_SCALE` 倍（以幽灵中心为原点）的同形剪影，
 * 正好填满飞行阶段的遮罩，遮罩里只露出光晕与白色幽灵，不露出下面的新主题界面。
 */
function createHalo(doc: Document): HTMLSpanElement {
  const k = GHOST_HALO_SCALE;
  const left = ((KIRO_MARK_DOME.cx - KIRO_MARK_VIEWBOX.x) / KIRO_MARK_VIEWBOX.width) * (1 - k) * 100;
  const top = ((KIRO_MARK_DOME.cy - KIRO_MARK_VIEWBOX.y) / KIRO_MARK_VIEWBOX.height) * (1 - k) * 100;
  const halo = doc.createElement('span');
  halo.className = 'theme-fx-ghost-halo';
  // 通过 CSSOM 设置几何，符合打包后的 CSP。
  halo.style.left = `${left}%`;
  halo.style.top = `${top}%`;
  halo.style.width = `${k * 100}%`;
  halo.style.height = `${k * 100}%`;
  // 纯黑底 + 半透明 --fx-ring（currentColor）叠成不透明的暗紫剪影。
  halo.innerHTML = kiroMarkSvgMarkup({ solid: true, fill: '#000' }) + kiroMarkSvgMarkup({ solid: true });
  return halo;
}
function createSprite(
  ctx: TransitionAnimatorContext,
  center: TransitionOrigin,
  spriteWidth = GHOST_SPRITE_WIDTH,
): HTMLElement {
  const doc = ctx.root.ownerDocument;
  const sprite = doc.createElement('div');
  sprite.className = 'theme-fx-ghost';
  // 位置与尺寸和 engulf 遮罩起点同一套几何，精灵轮廓与遮罩轮廓重合。
  const { size, position } = ghostMaskGeometry(center, spriteWidth);
  const [width, height] = size.split(' ');
  const [left, top] = position.split(' ');
  sprite.style.left = left;
  sprite.style.top = top;
  sprite.style.width = width;
  sprite.style.height = height;
  sprite.innerHTML = kiroMarkSvgMarkup();
  sprite.prepend(createHalo(doc));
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
// 吞没一开始就明显放大（不再长时间停在精灵大小），后段加速覆盖视口。
const ENGULF_EASE = 'cubic-bezier(0.45, 0, 0.8, 0.35)';

/** summon animator：在 View Transition `ready` 之后调用。 */
export const summonAnimator: TransitionAnimator = async (ctx) => {
  const { root, spec, origin, track } = ctx;
  const viewport = viewportOf(root);
  const center = { x: viewport.width / 2, y: viewport.height / 2 };
  const flicker = phaseTiming(spec, 'flicker');
  const flight = phaseTiming(spec, 'flight');
  const engulf = phaseTiming(spec, 'engulf');
  const bats = phaseTiming(spec, 'bats');
  const heroAnchor = summonHeroAnchor(root);
  const revealOrigin = heroAnchor?.origin ?? center;
  const frames = summonKeyframes(origin, viewport, heroAnchor);
  const handoff = { delay: 0, duration: SCAN_HANDOFF_MS };
  const reveal = heroAnchor ? { ...engulf, delay: SCAN_HANDOFF_MS } : engulf;
  const batPhase = { ...bats, delay: bats.delay + reveal.delay - engulf.delay };

  const sprite = createSprite(ctx, revealOrigin, heroAnchor?.width);
  // 平移 + 缩放以左上角为原点，与遮罩的 position / size 一一对应。
  sprite.style.transformOrigin = '0 0';
  // 内层幽灵 SVG 独立做弧线倾角与落地轻摆，不改变外层容器与 WKWebView 遮罩的几何对齐。
  const spriteSvg = sprite.querySelector(':scope > svg');
  const tiltSign = origin.x >= center.x ? -1 : 1;

  // 遮罩展开时从幽灵所在位置发出光波。
  const wave = root.ownerDocument.createElement('div');
  wave.className = 'theme-fx-summon-wave';
  wave.style.left = `${revealOrigin.x}px`;
  wave.style.top = `${revealOrigin.y}px`;
  ctx.fx.appendChild(wave);

  const animations: Animation[] = [];
  if (heroAnchor) {
    // 让局部遮罩、光晕和精灵一起淡入，旧扫把保持原位并独立淡出。
    const fade = { ...handoff, easing: SUMMON_EASE, fill: 'both' } as const;
    animations.push(
      track(root.animate([{ opacity: 1 }, { opacity: 0 }], { ...fade, pseudoElement: OLD_SCAN_BROOM })),
      track(root.animate([{ opacity: 0 }, { opacity: 1 }], { ...fade, pseudoElement: NEW_SNAPSHOT })),
    );
  } else {
    animations.push(
      track(root.animate(frames.flicker, { ...flicker, easing: 'linear', pseudoElement: OLD_SNAPSHOT })),
      track(sprite.animate(frames.flight, { ...flight, easing: SUMMON_EASE, fill: 'both' })),
    );
  }
  animations.push(
    // fill: 'both' 在起始帧就启用局部遮罩，淡入期间只显示 Kiro 所在的区域。
    track(root.animate(frames.track, {
      ...(heroAnchor ? handoff : flight),
      easing: SUMMON_EASE,
      fill: 'both',
      pseudoElement: NEW_SNAPSHOT,
    })),
    // 遮罩开始放大后精灵才淡出，露出遮罩内的新主题界面；淡出期间遮罩已明显大于精灵，
    // 不会出现“白色精灵褪成深色幽灵剪影”的中间态。
    track(sprite.animate([{ opacity: 1 }, { opacity: 0 }], {
      delay: reveal.delay + reveal.duration * 0.15,
      duration: reveal.duration * 0.35,
      easing: 'ease-in',
      fill: 'forwards',
    })),
    // 后创建的动画在合成顺序上覆盖 track；只向前填充，飞行阶段不干扰 track。
    track(root.animate(frames.engulf, { ...reveal, easing: ENGULF_EASE, fill: 'forwards', pseudoElement: NEW_SNAPSHOT })),
    track(
      wave.animate(
        [
          { transform: 'scale(0.18)', opacity: 0, offset: 0 },
          { transform: 'scale(0.42)', opacity: 0.72, offset: 0.18 },
          { transform: 'scale(1.65)', opacity: 0, offset: 1 },
        ],
        {
          delay: reveal.delay,
          duration: Math.round(reveal.duration * 0.72),
          easing: 'cubic-bezier(0.2, 0.7, 0.25, 1)',
          fill: 'both',
        },
      ),
    ),
  );
  if (spriteSvg && !heroAnchor) {
    animations.push(
      track(
        spriteSvg.animate(
          [
            { transform: `rotate(${tiltSign * 14}deg) scale(0.92, 1.08)`, offset: 0 },
            { transform: `rotate(${tiltSign * 10}deg) scale(1.04, 0.96)`, offset: 0.5 },
            { transform: `rotate(${-tiltSign * 6}deg) scale(0.98, 1.03)`, offset: 0.84 },
            { transform: 'rotate(0deg) scale(1)', offset: 1 },
          ],
          { ...flight, easing: SUMMON_EASE, fill: 'both' },
        ),
      ),
    );
  }
  for (const flightOfBat of batFlights(viewport, batPhase)) {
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
  const vanish = phaseTiming(spec, 'vanish');
  const wipe = phaseTiming(spec, 'wipe');
  const frames = dawnKeyframes(viewport);

  const dawnWash = root.ownerDocument.createElement('div');
  dawnWash.className = 'theme-fx-dawn-wash';
  ctx.fx.appendChild(dawnWash);

  const sunline = root.ownerDocument.createElement('div');
  sunline.className = 'theme-fx-sunline';
  ctx.fx.appendChild(sunline);

  const animations = [
    track(root.animate(frames.vanish, {
      ...vanish,
      easing: 'cubic-bezier(0.3, 0, 0.8, 0.15)',
      fill: 'forwards',
      pseudoElement: OLD_SCAN_GHOST,
    })),
    // fill: 'both' 让新快照在 vanish 期间完全被遮住。
    track(root.animate(frames.wipe, { ...wipe, easing: SUMMON_EASE, fill: 'both', pseudoElement: NEW_SNAPSHOT })),
    track(dawnWash.animate(frames.dawnWash, { ...wipe, easing: SUMMON_EASE, fill: 'both' })),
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
