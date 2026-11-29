import type { CSSProperties } from 'react';
import { BAT_PATH, BAT_VIEWBOX } from './bat';

/**
 * Kiroween 下扫描相关的主题变体（需求 6.9、6.10）。
 * 只在 `data-theme-key='kiroween'` 生效时由调用方条件渲染；颜色全部来自语义令牌，
 * 动画只作用于 transform / opacity（烛光闪烁的 keyframes 名含 flicker，见 decorations.css）。
 */

/** 南瓜灯雕刻的眼睛与嘴巴，坐标系与 164 px 的就绪光球一致。 */
const LANTERN_EYES = ['M34 58L50 34L62 60Z', 'M130 58L114 34L102 60Z'];
const LANTERN_MOUTH =
  'M42 118Q82 150 122 118L112 122L104 132L96 124L88 134L80 124L72 134L64 124L56 132L50 122Z';

export function LanternFace() {
  return (
    <svg
      className="kw-lantern-face"
      viewBox="0 0 164 164"
      aria-hidden="true"
      focusable="false"
      data-testid="kw-lantern-face"
    >
      {LANTERN_EYES.map((d) => (
        <path key={d} d={d} fill="currentColor" />
      ))}
      <path d={LANTERN_MOUTH} fill="currentColor" />
    </svg>
  );
}

/** 三只蝙蝠：半径与周期各不相同（需求 6.10）。inset 越大半径越小。 */
export const ORBIT_BATS = [
  { inset: 0, duration: '2.6s', start: '0deg', reverse: false },
  { inset: 18, duration: '4.2s', start: '130deg', reverse: true },
  { inset: 34, duration: '3.4s', start: '250deg', reverse: false },
] as const;

export function BatOrbits() {
  return (
    <>
      {ORBIT_BATS.map((bat, index) => (
        <div
          key={index}
          className={`kw-bat-orbit${bat.reverse ? ' reverse' : ''}`}
          style={
            {
              inset: bat.inset,
              '--kw-orbit-dur': bat.duration,
              '--kw-orbit-start': bat.start,
            } as CSSProperties
          }
          data-testid="kw-orbit-bat"
        >
          <svg
            className="kw-orbit-bat"
            viewBox={`0 0 ${BAT_VIEWBOX.width} ${BAT_VIEWBOX.height}`}
            aria-hidden="true"
            focusable="false"
          >
            <path d={BAT_PATH} fill="currentColor" />
          </svg>
        </div>
      ))}
    </>
  );
}
