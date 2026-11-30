import type { ComponentType, CSSProperties } from 'react';

/**
 * 清理成功的庆祝效果（需求 9.11）。
 *
 * 替换点：主题在注册表条目上提供 `celebration` 组件即可替换默认粒子迸发
 * （见 `lib/themes.ts` 的 `ThemeDefinition.celebration`，Kiroween 的幽灵版本由任务 11 接入）。
 * BottomActionBar 每次清理成功以新的 `burstKey` 挂载该组件，组件只需播放一次后静止。
 * 组件根元素应为 `aria-hidden` 且 `pointer-events: none`，只动画 transform 与 opacity（需求 9.13）。
 */
export interface CelebrationProps {
  /** 每次清理成功递增，用作重新播放的 key。 */
  burstKey: number;
}

export type CelebrationComponent = ComponentType<CelebrationProps>;

const PARTICLE_VECTORS = [
  { dx: '-46px', dy: '-26px', left: '16%', top: '45%', delay: '0ms' },
  { dx: '-24px', dy: '-38px', left: '32%', top: '30%', delay: '40ms' },
  { dx: '8px', dy: '-42px', left: '50%', top: '24%', delay: '80ms' },
  { dx: '30px', dy: '-34px', left: '68%', top: '32%', delay: '30ms' },
  { dx: '48px', dy: '-20px', left: '84%', top: '48%', delay: '70ms' },
  { dx: '-34px', dy: '26px', left: '24%', top: '65%', delay: '50ms' },
  { dx: '36px', dy: '24px', left: '76%', top: '65%', delay: '60ms' },
];

/** 默认粒子迸发：7 个品牌色圆点从提示条向外飞散并淡出（样式见 app.css 的 .sparkle-*）。 */
export function ParticleBurst({ burstKey }: CelebrationProps) {
  return (
    <div
      className="sparkle-burst"
      data-burst={burstKey}
      data-celebration="particles"
      aria-hidden="true"
      data-testid="cleanup-celebration"
    >
      {PARTICLE_VECTORS.map((dot, idx) => (
        <span
          key={idx}
          className="sparkle-dot"
          style={
            {
              left: dot.left,
              top: dot.top,
              animationDelay: dot.delay,
              '--dx': dot.dx,
              '--dy': dot.dy,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}

/** 主题未提供庆祝效果时使用默认粒子迸发。 */
export function resolveCelebration(theme: { celebration?: CelebrationComponent } | null | undefined): CelebrationComponent {
  return theme?.celebration ?? ParticleBurst;
}
