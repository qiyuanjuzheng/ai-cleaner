import { useEffect, useState } from 'react';
import { prefersReducedMotion } from '../../lib/motion';
import { BAT_PATH, BAT_VIEWBOX } from './bat';
import { GHOST_PATH, GHOST_VIEWBOX } from './ghost';

/**
 * Kiroween 装饰层（需求 6.7、6.8、6.12–6.15、13.6、13.7）。
 *
 * 固定定位的全窗口层，`pointer-events: none` 且 `aria-hidden`，层级高于画布、低于
 * Bottom_Dock 与模态框（样式见 styles/decorations.css）。元素：
 * - 侧边栏品牌旁 18 px 小幽灵，3.2 s 循环漂浮；
 * - 详情区右上角 120 px 蛛网，18% 不透明度，位于卡片之外；
 * - 详情区底部两层薄雾，高度 ≤ 120 px、不透明度 ≤ 0.35，分别以 40 s / 60 s 漂移；
 * - 每 25–40 s（随机）飞过一次的小蝙蝠。
 *
 * 所有动画只作用于 transform 与 opacity。窗口隐藏时 CSS 暂停动画，蝙蝠计时器也停止；
 * Reduced_Motion 下装饰静态显示，蝙蝠不飞行。所需 Web API 缺失时静态显示，不抛异常。
 */

export const BAT_MIN_DELAY_MS = 25_000;
export const BAT_MAX_DELAY_MS = 40_000;
/** 单次飞过时长，与 decorations.css 中 `.kw-bat` 的 animation-duration 一致。 */
export const BAT_FLIGHT_MS = 6_000;

/** 下一次蝙蝠飞过前的等待时间，落在 [25 s, 40 s] 内。 */
export function nextBatDelay(random: () => number = Math.random): number {
  const r = Math.min(Math.max(random(), 0), 1);
  return Math.round(BAT_MIN_DELAY_MS + r * (BAT_MAX_DELAY_MS - BAT_MIN_DELAY_MS));
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const update = () => setVisible(!document.hidden);
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

/** 蝙蝠飞过调度：仅在窗口可见且未开启减少动态效果时计时；卸载或隐藏时清除计时器。 */
function useBatFlyby(visible: boolean): [number, () => void] {
  const [flight, setFlight] = useState(0);
  const [flying, setFlying] = useState(false);
  useEffect(() => {
    if (!flying) return undefined;
    // 兜底：animationend 未触发（动画不受支持或被暂停后卸载）时也结束本次飞行。
    const fallback = setTimeout(() => setFlying(false), BAT_FLIGHT_MS + 500);
    return () => clearTimeout(fallback);
  }, [flying]);
  useEffect(() => {
    if (!visible || flying || prefersReducedMotion()) return undefined;
    const timer = setTimeout(() => {
      setFlight((n) => n + 1);
      setFlying(true);
    }, nextBatDelay());
    return () => clearTimeout(timer);
  }, [visible, flying]);
  return [flying ? flight : 0, () => setFlying(false)];
}

function Cobweb() {
  return (
    <svg className="kw-cobweb" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round">
        {/* 从右上角发散的放射线 */}
        <path d="M120 0L0 0M120 0L6 46M120 0L36 88M120 0L74 114M120 0L120 120" />
        {/* 同心的下垂弧线 */}
        <path d="M96 0Q100 10 112 10Q114 18 120 24" />
        <path d="M72 0Q78 18 98 22Q102 36 120 48" />
        <path d="M48 0Q54 28 84 36Q90 58 120 72" />
        <path d="M24 0Q30 38 70 50Q78 80 120 96" />
      </g>
    </svg>
  );
}

export function KiroweenDecorations() {
  const visible = useDocumentVisible();
  const [flight, landed] = useBatFlyby(visible);

  return (
    <div className="kiroween-decorations" aria-hidden="true" data-testid="kiroween-decorations">
      <span className="kw-sidebar-ghost">
        <svg viewBox={`0 0 ${GHOST_VIEWBOX.width} ${GHOST_VIEWBOX.height}`} focusable="false">
          <path d={GHOST_PATH} fill="currentColor" fillRule="evenodd" />
        </svg>
      </span>
      <Cobweb />
      <div className="kw-mist" data-testid="kiroween-mist">
        <span className="kw-mist-layer kw-mist-a" />
        <span className="kw-mist-layer kw-mist-b" />
      </div>
      {flight > 0 ? (
        <span key={flight} className="kw-bat" data-testid="kiroween-bat" onAnimationEnd={landed}>
          <svg viewBox={`0 0 ${BAT_VIEWBOX.width} ${BAT_VIEWBOX.height}`} focusable="false">
            <path d={BAT_PATH} fill="currentColor" />
          </svg>
        </span>
      ) : null}
    </div>
  );
}
