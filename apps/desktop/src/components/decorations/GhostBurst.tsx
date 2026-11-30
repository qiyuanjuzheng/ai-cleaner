import type { CSSProperties } from 'react';
import type { CelebrationProps } from '../CelebrationBurst';
import { prefersReducedMotion } from '../../lib/motion';
import { GHOST_PATH, GHOST_VIEWBOX } from './ghost';

/**
 * Kiroween 的清理成功效果（需求 6.11、6.15）。
 *
 * 完整动效：6 只小幽灵错开起飞，各自上浮并淡出，最后一只在 1.2 s 时结束
 * （时长 900 ms + 最大延迟 300 ms）。只动画 transform 与 opacity（需求 9.13）。
 * Reduced_Motion：只显示单个幽灵图标，100 ms 淡入后静止。
 * 样式见 `styles/decorations.css` 的 `.kw-ghost-burst*` 与 `motion.css` 的减少动态效果块。
 */

/** 每只幽灵动画时长（ms）。 */
export const GHOST_RISE_MS = 900;

/** 6 只幽灵的起点、上浮距离、横向漂移、尺寸与延迟；最大延迟 + 时长 = 1200 ms。 */
export const BURST_GHOSTS = [
  { left: '14%', rise: '-34px', drift: '-6px', size: 12, delay: 0 },
  { left: '30%', rise: '-42px', drift: '4px', size: 14, delay: 120 },
  { left: '46%', rise: '-48px', drift: '-3px', size: 16, delay: 40 },
  { left: '62%', rise: '-40px', drift: '5px', size: 13, delay: 200 },
  { left: '78%', rise: '-36px', drift: '-4px', size: 12, delay: 80 },
  { left: '90%', rise: '-30px', drift: '3px', size: 11, delay: 300 },
] as const;

function GhostIcon({ size }: { size: number }) {
  return (
    <svg
      viewBox={`0 0 ${GHOST_VIEWBOX.width} ${GHOST_VIEWBOX.height}`}
      width={size}
      height={(size * GHOST_VIEWBOX.height) / GHOST_VIEWBOX.width}
      aria-hidden="true"
      focusable="false"
    >
      <path d={GHOST_PATH} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}

export function GhostBurst({ burstKey }: CelebrationProps) {
  const reduced = prefersReducedMotion();
  return (
    <div
      className={`kw-ghost-burst${reduced ? ' reduced' : ''}`}
      data-burst={burstKey}
      data-celebration="ghosts"
      aria-hidden="true"
      data-testid="cleanup-celebration"
    >
      {reduced ? (
        <span className="kw-burst-ghost kw-burst-ghost-static" data-testid="kw-burst-ghost">
          <GhostIcon size={16} />
        </span>
      ) : (
        BURST_GHOSTS.map((ghost, index) => (
          <span
            key={index}
            className="kw-burst-ghost"
            data-testid="kw-burst-ghost"
            style={
              {
                left: ghost.left,
                animationDelay: `${ghost.delay}ms`,
                '--kw-rise': ghost.rise,
                '--kw-drift': ghost.drift,
              } as CSSProperties
            }
          >
            <GhostIcon size={ghost.size} />
          </span>
        ))
      )}
    </div>
  );
}
