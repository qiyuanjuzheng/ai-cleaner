import { useId } from 'react';
import type { CSSProperties } from 'react';
import { KIRO_MARK_BODY_PATH, KIRO_MARK_EYES, KIRO_MARK_VIEWBOX_ATTR } from './ghost';

/**
 * Kiroween 下扫描相关的主题变体：Kiro 幽灵主角、南瓜点缀与幽灵轨道扫描器。
 * 只在 `data-theme-key='kiroween'` 生效时由调用方条件渲染；颜色全部来自语义令牌 / 调色板变量，
 * 动画只作用于 transform / opacity（烛光闪烁的 keyframes 名含 flicker，见 decorations.css）。
 */

interface KiroGhostProps {
  /** 'small' 用于扫描中的轨道中心。 */
  size?: 'large' | 'small';
  /** 在脚边放一只小南瓜灯（就绪态）。 */
  pumpkin?: boolean;
}

/**
 * Kiro 幽灵主角（官方图标矢量标志）：紫色圆角方块底 + 外发光 → 白色身体 → 眼睛（可眨眼）；整个标志整体漂浮 / 摇摆，不扭曲官方造型；
 * 地面椭圆阴影与漂浮同步缩放。漂浮由三层独立周期的 transform 合成（横向漂移、纵向起伏、旋转摇摆）。
 * 悬停/聚焦时的小跳由外层按钮的 CSS 驱动。
 */
export function KiroGhost({ size = 'large', pumpkin = false }: KiroGhostProps) {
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
      {pumpkin ? <PumpkinAccent /> : null}
    </div>
  );
}
/** 脚边的小南瓜灯：三瓣南瓜、绿色瓜蒂、雕刻的脸，背后的烛光轻微闪烁。 */
export function PumpkinAccent() {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const skinId = `kw-skin-${uid}`;
  return (
    <div className="kw-pumpkin" aria-hidden="true" data-testid="kw-pumpkin">
      <div className="kw-pumpkin-glow" />
      <svg viewBox="0 0 48 40" focusable="false">
        <defs>
          <radialGradient id={skinId} cx="0.38" cy="0.3" r="0.8">
            <stop offset="0" className="kw-pumpkin-stop-a" />
            <stop offset="0.6" className="kw-pumpkin-stop-b" />
            <stop offset="1" className="kw-pumpkin-stop-c" />
          </radialGradient>
        </defs>
        <ellipse cx="13" cy="26" rx="10.5" ry="12.5" fill={`url(#${skinId})`} />
        <ellipse cx="35" cy="26" rx="10.5" ry="12.5" fill={`url(#${skinId})`} />
        <ellipse cx="24" cy="25" rx="12" ry="14" fill={`url(#${skinId})`} />
        <path d="M17 14C14 22 14 30 17 38M31 14C34 22 34 30 31 38" className="kw-pumpkin-rib" />
        <path d="M22.5 11.5C22.5 7 25 4.5 29 4.5L29.5 8C27.5 8 26.5 9.5 26.5 12Z" className="kw-pumpkin-stem" />
        <path d="M16.5 22L20.5 22L18.5 18.2Z M27.5 22L31.5 22L29.5 18.2Z" className="kw-pumpkin-face" />
        <path
          d="M17.5 29Q24 35.5 30.5 29L28.4 29.6L26.8 31.4L24 29.8L21.2 31.4L19.6 29.6Z"
          className="kw-pumpkin-face"
        />
      </svg>
    </div>
  );
}

/**
 * 轨道幽灵：椭圆轨道由两层嵌套的正弦缓动 translateX / translateY（相差 1/4 周期）合成，
 * 纵向同时驱动缩放与透明度，近大远小。半径、周期、相位、倾角各不相同。
 * 全部只动画 transform / opacity。
 */
export const ORBIT_GHOSTS = [
  { rx: 112, ry: 42, duration: 7.2, phase: 0, tilt: -10, size: 22, reverse: false },
  { rx: 92, ry: 52, duration: 5.6, phase: 0.35, tilt: 16, size: 17, reverse: true },
  { rx: 126, ry: 36, duration: 9, phase: 0.62, tilt: 4, size: 26, reverse: false },
  { rx: 80, ry: 46, duration: 6.4, phase: 0.85, tilt: -26, size: 15, reverse: true },
] as const;

/** 扫描弧 + 幽灵轨道 + 居中的 Kiro 幽灵（Kiroween 的扫描中心）。 */
export function GhostOrbits() {
  return (
    <>
      <div className="kw-scan-track" />
      <div className="kw-scan-arc" data-testid="kw-scan-arc" />
      <KiroGhost size="small" />
      {ORBIT_GHOSTS.map((g, index) => (
        <div
          key={index}
          className="kw-orbit"
          data-testid="kw-orbit-ghost"
          style={
            {
              '--kw-rx': `${g.rx}px`,
              '--kw-ry': `${g.ry}px`,
              '--kw-dur': `${g.duration}s`,
              '--kw-phase': g.phase,
              '--kw-tilt': `${g.tilt}deg`,
              '--kw-size': `${g.size}px`,
              '--kw-dir': g.reverse ? 'alternate-reverse' : 'alternate',
              '--kw-face-dir': g.reverse ? 'reverse' : 'normal',
            } as CSSProperties
          }
        >
          <div className="kw-orbit-x">
            <div className="kw-orbit-y">
              <div className="kw-orbit-face">
                <svg className="kw-orbit-ghost" viewBox={KIRO_MARK_VIEWBOX_ATTR} focusable="false">
                  <path d={KIRO_MARK_BODY_PATH} />
                  {KIRO_MARK_EYES.map((d) => (
                    <path key={d} d={d} className="kw-orbit-eye" />
                  ))}
                </svg>
              </div>
            </div>
          </div>
        </div>
      ))}
    </>
  );
}
