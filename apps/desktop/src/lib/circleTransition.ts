/**
 * circle 圆形揭示过渡（需求 8.1、8.2、4.8、8.12）。
 *
 * 用于 `light ↔ dark`，包括“跟随系统”下系统明暗变化（`source: 'system'`）。
 * 在 View Transition 中：
 * - 新快照 `clip-path: circle(0 at x y)` → `circle(R at x y)`，R 为原点到最远视口角的距离；
 * - FX 光环沿揭示边缘同步缩放，颜色取自主题令牌 `--fx-ring`；
 * - 旧快照缩放至 0.985 并变暗。
 *
 * 只动画 `clip-path`、`transform`、`opacity`、`filter`（需求 9.13），快照为合成图像，不触发重新布局。
 * 时长来自 `CIRCLE_TRANSITION`（680 ms）。
 */
import {
  registerTransitionAnimator,
  type TransitionAnimator,
  type TransitionOrigin,
} from './themeTransition';

/** 揭示边缘与主光环共用的缓动，保证主光环始终贴着裁剪边缘。 */
export const CIRCLE_EASING = 'cubic-bezier(0.65, 0, 0.35, 1)';
/** 次级拖尾光环缓动：略微滞后于主光环，营造柔和的液态光波景深。 */
export const CIRCLE_ECHO_EASING = 'cubic-bezier(0.52, 0, 0.24, 1)';
/** 原点微光爆发时长（ms），远小于总时长预算。 */
export const CIRCLE_FLARE_MS = 280;
/** 旧快照最终缩放比例。 */
export const CIRCLE_OLD_SCALE = 0.985;
/** 旧快照最终亮度。 */
export const CIRCLE_OLD_BRIGHTNESS = 0.82;

/** 原点到视口最远角的距离（像素，向上取整）。原点超出视口时同样成立。 */
export function circleRevealRadius(origin: TransitionOrigin, width: number, height: number): number {
  const dx = Math.max(Math.abs(origin.x), Math.abs(width - origin.x));
  const dy = Math.max(Math.abs(origin.y), Math.abs(height - origin.y));
  return Math.ceil(Math.hypot(dx, dy));
}

export interface CircleKeyframes {
  reveal: Keyframe[];
  recede: Keyframe[];
  ring: Keyframe[];
  echoRing: Keyframe[];
  flare: Keyframe[];
}

/** 生成五组关键帧（新旧快照 + 主光环 + 次级尾迹环 + 原点微光点）；纯函数，便于测试。 */
export function circleKeyframes(origin: TransitionOrigin, radius: number): CircleKeyframes {
  const at = `${origin.x}px ${origin.y}px`;
  return {
    reveal: [{ clipPath: `circle(0px at ${at})` }, { clipPath: `circle(${radius}px at ${at})` }],
    recede: [
      { transform: 'scale(1)', filter: 'brightness(1)' },
      { transform: `scale(${CIRCLE_OLD_SCALE})`, filter: `brightness(${CIRCLE_OLD_BRIGHTNESS})` },
    ],
    ring: [
      { transform: 'scale(0)', opacity: 1, offset: 0 },
      { transform: 'scale(0.85)', opacity: 1, offset: 0.85 },
      { transform: 'scale(1)', opacity: 0, offset: 1 },
    ],
    echoRing: [
      { transform: 'scale(0)', opacity: 0, offset: 0 },
      { transform: 'scale(0.18)', opacity: 0.58, offset: 0.16 },
      { transform: 'scale(0.82)', opacity: 0.42, offset: 0.8 },
      { transform: 'scale(1.03)', opacity: 0, offset: 1 },
    ],
    flare: [
      { transform: 'scale(0.25)', opacity: 0.9, offset: 0 },
      { transform: 'scale(1.1)', opacity: 0.55, offset: 0.45 },
      { transform: 'scale(1.75)', opacity: 0, offset: 1 },
    ],
  };
}

/** circle animator：在 View Transition `ready` 之后调用。 */
export const circleAnimator: TransitionAnimator = async (ctx) => {
  const { root, fx, origin, spec, signal, track } = ctx;
  const win = root.ownerDocument.defaultView;
  const width = win?.innerWidth ?? root.clientWidth;
  const height = win?.innerHeight ?? root.clientHeight;
  const radius = circleRevealRadius(origin, width, height);
  const frames = circleKeyframes(origin, radius);
  const timing: KeyframeAnimationOptions = {
    duration: spec.durationMs,
    easing: CIRCLE_EASING,
    fill: 'both',
  };

  // 主光环：直径 2R、圆心在原点，从 scale(0) 放大，与裁剪圆半径同步。
  const ring = root.ownerDocument.createElement('div');
  ring.className = 'theme-fx-ring';
  ring.style.left = `${origin.x - radius}px`;
  ring.style.top = `${origin.y - radius}px`;
  ring.style.width = `${radius * 2}px`;
  ring.style.height = `${radius * 2}px`;
  fx.appendChild(ring);

  // 次级拖尾柔光环：略微滞后于主光环扩散，增强光波质感。
  const echoRing = root.ownerDocument.createElement('div');
  echoRing.className = 'theme-fx-ring-echo';
  echoRing.style.left = `${origin.x - radius}px`;
  echoRing.style.top = `${origin.y - radius}px`;
  echoRing.style.width = `${radius * 2}px`;
  echoRing.style.height = `${radius * 2}px`;
  fx.appendChild(echoRing);

  // 原点微光爆发点：点击卡片中心瞬时点亮，强化触发反馈。
  const flare = root.ownerDocument.createElement('div');
  flare.className = 'theme-fx-flare';
  flare.style.left = `${origin.x}px`;
  flare.style.top = `${origin.y}px`;
  fx.appendChild(flare);

  const animations = [
    track(root.animate(frames.reveal, { ...timing, pseudoElement: '::view-transition-new(root)' })),
    track(root.animate(frames.recede, { ...timing, pseudoElement: '::view-transition-old(root)' })),
    track(ring.animate(frames.ring, timing)),
    track(echoRing.animate(frames.echoRing, { duration: spec.durationMs, easing: CIRCLE_ECHO_EASING, fill: 'both' })),
    track(
      flare.animate(frames.flare, {
        duration: Math.min(CIRCLE_FLARE_MS, spec.durationMs),
        easing: 'cubic-bezier(0.05, 0.7, 0.1, 1)',
        fill: 'both',
      }),
    ),
  ];

  try {
    await Promise.all(animations.map((animation) => animation.finished));
  } catch (error) {
    // 打断时动画被取消，finished 以 AbortError reject，属于正常结束。
    if (!signal.aborted) throw error;
  }
};

/** 注册默认的 circle animator，返回注销函数。在应用入口调用一次。 */
export function installCircleTransition(): () => void {
  return registerTransitionAnimator('circle', circleAnimator);
}
