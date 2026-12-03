import { useId } from 'react';
import type { CSSProperties } from 'react';
import { KIRO_MARK_BODY_PATH, KIRO_MARK_EYES, KIRO_MARK_VIEWBOX_ATTR } from './ghost';
import { FlappingBatSvg } from './KiroweenDecorations';

/**
 * Kiroween 下扫描相关的主题变体：Kiro 幽灵主角与幽灵+蝙蝠混合轨道扫描器。
 * 只在 `data-theme-key='kiroween'` 生效时由调用方条件渲染；颜色全部来自语义令牌 / 调色板变量，
 * 动画只作用于 transform / opacity。
 */

interface KiroGhostProps {
  /** 'small' 用于扫描中的轨道中心。 */
  size?: 'large' | 'small';
}

/**
 * Kiro 幽灵主角（官方图标矢量标志）：紫色圆形底 + 外发光 → 白色身体 → 眼睛（可眨眼）；整个标志整体漂浮 / 摇摆，不扭曲官方造型；
 * 地面椭圆阴影与漂浮同步缩放。漂浮由三层独立周期的 transform 合成（横向漂移、纵向起伏、旋转摇摆）。
 * 悬停/聚焦时的小跳由外层按钮的 CSS 驱动。
 */
export function KiroGhost({ size = 'large' }: KiroGhostProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const bodyId = `kw-body-${uid}`;
  return (
    <div
      className={`kw-hero-ghost${size === 'small' ? ' small' : ''}`}
      aria-hidden="true"
      data-testid="kw-hero-ghost"
    >
      <div className="kw-ghost-halo">
        <div className="kw-ghost-glow" />
      </div>
      {size === 'large' ? <div className="kw-ghost-tile" /> : null}
      <div className="kw-ghost-ground">
        <div className="kw-ghost-shadow" />
      </div>
      <div className="kw-ghost-lift">
        <div className="kw-ghost-drift">
          <div className="kw-ghost-float">
            <svg viewBox={KIRO_MARK_VIEWBOX_ATTR} focusable="false" className="kw-ghost-svg">
              <defs>
                <linearGradient id={bodyId} gradientUnits="userSpaceOnUse" x1="10" y1="4" x2="14" y2="20">
                  <stop offset="0" className="kw-stop-top" />
                  <stop offset="1" className="kw-stop-bottom" />
                </linearGradient>
              </defs>
              <g className="kw-ghost-sway">
                <path d={KIRO_MARK_BODY_PATH} fill={`url(#${bodyId})`} />
                <g className="kw-ghost-eyes">
                  {KIRO_MARK_EYES.map((d) => (
                    <path key={d} d={d} className="kw-ghost-eye" />
                  ))}
                </g>
              </g>
            </svg>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * 轨道小伙伴（2 只小幽灵 + 3 只拍翅小蝙蝠）：椭圆轨道由两层嵌套的正弦缓动 translateX / translateY
 * （相差 1/4 周期）合成，纵向同时驱动缩放与透明度，近大远小。半径、周期、相位、倾角各不相同。
 * 全部只动画 transform / opacity。
 */
export const ORBIT_GHOSTS = [
  { kind: 'ghost', rx: 112, ry: 42, duration: 7.2, phase: 0, tilt: -10, size: 22, reverse: false, flap: 0.34 },
  { kind: 'bat', rx: 96, ry: 52, duration: 5.4, phase: 0.28, tilt: 16, size: 28, reverse: true, flap: 0.32 },
  { kind: 'ghost', rx: 128, ry: 36, duration: 9, phase: 0.56, tilt: 4, size: 24, reverse: false, flap: 0.34 },
  { kind: 'bat', rx: 82, ry: 46, duration: 6.2, phase: 0.78, tilt: -24, size: 24, reverse: true, flap: 0.28 },
  { kind: 'bat', rx: 120, ry: 50, duration: 4.8, phase: 0.14, tilt: 28, size: 22, reverse: false, flap: 0.26 },
] as const;

/** 扫描弧 + 幽灵与蝙蝠轨道 + 居中的 Kiro 幽灵（Kiroween 的扫描中心）。 */
export function GhostOrbits() {
  return (
    <>
      <div className="kw-scan-track" />
      <div className="kw-scan-arc" data-testid="kw-scan-arc" />
      <KiroGhost size="small" />
      {ORBIT_GHOSTS.map((g, index) => {
        const angle = g.phase * Math.PI * 2;
        const staticX = Math.round(Math.cos(angle) * g.rx);
        const staticY = Math.round(Math.sin(angle) * g.ry);
        return (
          <div
            key={index}
            className="kw-orbit"
            data-testid="kw-orbit-ghost"
            data-orbit-kind={g.kind}
            style={
              {
                '--kw-rx': `${g.rx}px`,
                '--kw-ry': `${g.ry}px`,
                '--kw-static-x': `${staticX}px`,
                '--kw-static-y': `${staticY}px`,
                '--kw-dur': `${g.duration}s`,
                '--kw-phase': g.phase,
                '--kw-tilt': `${g.tilt}deg`,
                '--kw-size': `${g.size}px`,
                '--kw-dir': g.reverse ? 'alternate-reverse' : 'alternate',
                '--kw-face-dir': g.reverse ? 'reverse' : 'normal',
                '--kw-flap-dur': `${g.flap}s`,
              } as CSSProperties
            }
          >
            <div className="kw-orbit-x">
              <div className="kw-orbit-y">
                <div className="kw-orbit-face">
                  {g.kind === 'bat' ? (
                    <FlappingBatSvg className="kw-orbit-bat" />
                  ) : (
                    <svg className="kw-orbit-ghost" viewBox={KIRO_MARK_VIEWBOX_ATTR} focusable="false">
                      <path d={KIRO_MARK_BODY_PATH} />
                      {KIRO_MARK_EYES.map((d) => (
                        <path key={d} d={d} className="kw-orbit-eye" />
                      ))}
                    </svg>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}
