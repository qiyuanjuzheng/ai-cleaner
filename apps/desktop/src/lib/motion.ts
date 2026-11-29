/**
 * Motion_System 的 TS 常量（需求 9.1–9.3、9.9、9.15、9.19）。
 *
 * 与 `styles/motion.css` 中的同名 CSS 令牌一一对应（`--dur-press` ↔ `DURATION.press`），
 * 供需要在 JS 中驱动动画的组件（CountUp、Presence 兜底超时等）使用。
 * 应用内不提供动效设置：完整或精简只由操作系统的 `prefers-reduced-motion` 决定。
 */

/** 时长令牌，单位 ms。 */
export const DURATION = {
  press: 90,
  hover: 140,
  enter: 220,
  exit: 160,
  view: 260,
  emphasis: 320,
  count: 600,
  /** 慢速淡入淡出（发现客户端卡片出场/退场）。 */
  fade: 600,
  /** 客户端卡片推入：track 位移与卡片滑入，比 view 更舒缓。 */
  glide: 450
} as const;

export type DurationToken = keyof typeof DURATION;

/** 缓动令牌，取值与 CSS `--ease-*` 相同。 */
export const EASING = {
  standard: 'cubic-bezier(0.2, 0, 0, 1)',
  enter: 'cubic-bezier(0.05, 0.7, 0.1, 1)',
  exit: 'cubic-bezier(0.3, 0, 0.8, 0.15)',
  /** 仅用于按下后的回弹。 */
  spring: 'cubic-bezier(0.34, 1.4, 0.64, 1)'
} as const;

export type EasingToken = keyof typeof EASING;

/** Reduced_Motion 下淡入淡出的时长上限（需求 9.15）。 */
export const REDUCED_MOTION_FADE_MS = 100;

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** 当前是否开启了系统的减少动态效果；不支持 `matchMedia` 时视为未开启。 */
export function prefersReducedMotion(win: Pick<Window, 'matchMedia'> | null | undefined = globalThis.window): boolean {
  try {
    return Boolean(win?.matchMedia?.(REDUCED_MOTION_QUERY).matches);
  } catch {
    return false;
  }
}

/** 订阅减少动态效果偏好的变化，返回取消订阅函数。不支持时为空操作。 */
export function onReducedMotionChange(
  listener: (reduced: boolean) => void,
  win: Pick<Window, 'matchMedia'> | null | undefined = globalThis.window
): () => void {
  let mql: MediaQueryList | undefined;
  try {
    mql = win?.matchMedia?.(REDUCED_MOTION_QUERY);
  } catch {
    mql = undefined;
  }
  if (!mql || typeof mql.addEventListener !== 'function') return () => {};
  const handler = (event: MediaQueryListEvent) => listener(event.matches);
  mql.addEventListener('change', handler);
  return () => mql?.removeEventListener('change', handler);
}

/**
 * 按当前偏好返回动效时长：Reduced_Motion 下进入/退出/视图/强调收至 100 ms，
 * 数值滚动为 0（直接跳到目标值），悬停与按下保持不变。
 */
export function motionDuration(token: DurationToken, reduced: boolean = prefersReducedMotion()): number {
  if (!reduced) return DURATION[token];
  if (token === 'count') return 0;
  if (token === 'press' || token === 'hover') return DURATION[token];
  return Math.min(DURATION[token], REDUCED_MOTION_FADE_MS);
}
