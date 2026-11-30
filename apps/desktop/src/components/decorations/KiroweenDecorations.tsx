import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { prefersReducedMotion } from '../../lib/motion';
import {
  BAT_BODY_PATH,
  BAT_LEFT_WING_PATH,
  BAT_RIGHT_WING_PATH,
  BAT_VIEWBOX,
} from './bat';
import { GHOST_PATH, GHOST_VIEWBOX } from './ghost';

/**
 * Kiroween 装饰层（需求 6.7、6.8、6.12–6.15、13.6、13.7）。
 *
 * 固定定位的全窗口层，`pointer-events: none` 且 `aria-hidden`，层级高于画布、低于
 * Bottom_Dock 与模态框（样式见 styles/decorations.css）。元素：
 * - 侧边栏品牌旁 18 px 小幽灵，3.2 s 循环漂浮；
 * - 详情区右上角 120 px 蛛网，18% 不透明度，位于卡片之外；
 * - 详情区底部两层薄雾，高度 ≤ 120 px、不透明度 ≤ 0.35，分别以 40 s / 60 s 漂移；
 * - 多只常驻夜空巡游小蝙蝠（扇动翅膀、错开轨迹与大小）；
 * - 每 25–40 s（随机）成群掠过一次的小蝙蝠群。
 *
 * 所有动画只作用于 transform 与 opacity。窗口隐藏时 CSS 暂停动画，蝙蝠计时器也停止；
 * Reduced_Motion 下装饰静态显示，蝙蝠不飞行。所需 Web API 缺失时静态显示，不抛异常。
 */

export const BAT_MIN_DELAY_MS = 25_000;
export const BAT_MAX_DELAY_MS = 40_000;
/** 单次飞过时长，与 decorations.css 中 `.kw-bat` 的 animation-duration 一致。 */
export const BAT_FLIGHT_MS = 6_000;

/** 常驻夜空巡游的小蝙蝠：不同高度、大小、方向、速度与拍翅频率，错开相位营造活灵活现的万圣夜氛围。 */
export const AMBIENT_BATS = [
  { top: 58, width: 26, duration: 18, delay: -3, flap: 0.34, opacity: 0.72, reverse: false },
  { top: 118, width: 20, duration: 23, delay: -11, flap: 0.29, opacity: 0.56, reverse: true },
  { top: 184, width: 24, duration: 21, delay: -16, flap: 0.38, opacity: 0.5, reverse: false },
  { top: 88, width: 17, duration: 15, delay: -7, flap: 0.26, opacity: 0.62, reverse: true },
] as const;

/** 偶现掠过的蝙蝠小群（3 只错开编队，共用一次飞越窗口）。 */
const FLYBY_FLOCK = [
  { offsetX: 0, offsetY: 0, width: 28, delay: 0, flap: 0.3 },
  { offsetX: -34, offsetY: 16, width: 22, delay: 0.22, flap: 0.26 },
  { offsetX: -18, offsetY: -14, width: 19, delay: 0.4, flap: 0.34 },
] as const;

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

/** 可扇动双翼的小蝙蝠矢量图形。 */
export function FlappingBatSvg({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox={`0 0 ${BAT_VIEWBOX.width} ${BAT_VIEWBOX.height}`}
      focusable="false"
      aria-hidden="true"
    >
      <g transform="translate(17 9)">
        <path className="kw-bat-wing kw-bat-wing-l" d={BAT_LEFT_WING_PATH} fill="currentColor" />
      </g>
      <g transform="translate(23 9)">
        <path className="kw-bat-wing kw-bat-wing-r" d={BAT_RIGHT_WING_PATH} fill="currentColor" />
      </g>
      <path className="kw-bat-body" d={BAT_BODY_PATH} fill="currentColor" />
    </svg>
  );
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
      {AMBIENT_BATS.map((bat, idx) => (
        <span
          key={idx}
          className={`kw-ambient-bat${bat.reverse ? ' reverse' : ''}`}
          data-testid="kiroween-ambient-bat"
          style={
            {
              top: `${bat.top}px`,
              width: `${bat.width}px`,
              height: `${bat.width / 2}px`,
              '--kw-ambient-dur': `${bat.duration}s`,
              '--kw-ambient-delay': `${bat.delay}s`,
              '--kw-ambient-opacity': bat.opacity,
              '--kw-flap-dur': `${bat.flap}s`,
            } as CSSProperties
          }
        >
          <span className="kw-ambient-bat-bob">
            <FlappingBatSvg />
          </span>
        </span>
      ))}
      {flight > 0 ? (
        <span
          key={flight}
          className="kw-bat"
          data-testid="kiroween-bat"
          onAnimationEnd={(e) => {
            if (e.target === e.currentTarget) landed();
          }}
        >
          {FLYBY_FLOCK.map((member, idx) => (
            <span
              key={idx}
              className="kw-bat-flock-member"
              style={
                {
                  width: `${member.width}px`,
                  height: `${member.width / 2}px`,
                  transform: `translate(${member.offsetX}px, ${member.offsetY}px)`,
                  '--kw-flap-dur': `${member.flap}s`,
                  '--kw-flap-delay': `${member.delay}s`,
                } as CSSProperties
              }
            >
              <FlappingBatSvg />
            </span>
          ))}
        </span>
      ) : null}
    </div>
  );
}
