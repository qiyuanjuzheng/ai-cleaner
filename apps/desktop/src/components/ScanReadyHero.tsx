import { Cpu, Layers, ShieldCheck, Sparkles } from 'lucide-react';
import { useRef } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { trashName } from '../lib/format';
import { prefersReducedMotion } from '../lib/motion';
import type { PlatformKind } from '../rpc/types';
import type { ThemeKey } from '../lib/themes';
import { KiroGhost } from './decorations/KiroweenScanner';

interface ScanReadyHeroProps {
  platform: PlatformKind;
  onStartScan: () => void;
  /** 当前 data-theme-key；为 kiroween 时光球换成 Kiro 幽灵主角。 */
  themeKey?: ThemeKey;
}

/** 磁吸光球最大跟手位移（px）。 */
const MAX_MAGNET_OFFSET = 9;

export function ScanReadyHero({
  platform,
  onStartScan,
  themeKey,
}: ScanReadyHeroProps) {
  const kiroween = themeKey === 'kiroween';
  const magnetRef = useRef<HTMLDivElement | null>(null);

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (kiroween || prefersReducedMotion()) return;
    const node = magnetRef.current;
    if (!node) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.min(Math.max(((event.clientX - rect.left) / rect.width - 0.5) * 2, -1), 1);
    const ny = Math.min(Math.max(((event.clientY - rect.top) / rect.height - 0.5) * 2, -1), 1);
    node.style.setProperty('--mag-x', `${(nx * MAX_MAGNET_OFFSET).toFixed(2)}px`);
    node.style.setProperty('--mag-y', `${(ny * MAX_MAGNET_OFFSET).toFixed(2)}px`);
  };

  const handleStagePointerLeave = () => {
    const node = magnetRef.current;
    if (!node) return;
    node.style.removeProperty('--mag-x');
    node.style.removeProperty('--mag-y');
  };

  const trash = trashName(platform);
  const highlights = [
    { icon: Cpu, label: '覆盖 42 款 AI 客户端', tint: 'var(--fill-link)' },
    { icon: Layers, label: '三级风险智能分级', tint: 'var(--fill-excluded)' },
    { icon: ShieldCheck, label: `仅移入系统${trash}`, tint: 'var(--fill-recommended)' },
  ];

  return (
    <section className="hero-center-stage ready-hero-stage" data-testid="scan-ready-hero">
      <div className="ready-hero-head">
        <h1 className="ready-hero-title">扫描本机 AI 客户端空间</h1>
        <p className="ready-hero-desc">
          识别缓存、日志、会话记录与临时文件，高风险项默认不勾选，清理仅移入系统{trash}。
        </p>
      </div>

      <div
        className={`ready-orb-stage${kiroween ? ' is-kiroween' : ''}`}
        onPointerMove={handleStagePointerMove}
        onPointerLeave={handleStagePointerLeave}
      >
        {!kiroween && (
          <>
            <span className="ready-orb-aura" aria-hidden="true" />
            <span className="ready-orb-ring ready-orb-ring-outer" aria-hidden="true" />
            <span className="ready-orb-ring ready-orb-ring-inner" aria-hidden="true" />
          </>
        )}

        <div ref={magnetRef} className="ready-orb-magnet">
          <button
            type="button"
            className="ready-orb-btn"
            onClick={onStartScan}
            data-testid="start-scan-button"
            data-kiro-ghost={kiroween || undefined}
          >
            {/* Kiroween：Kiro 幽灵在上，标签在下；悬停/聚焦时幽灵抬升、光晕增强。 */}
            {kiroween ? <KiroGhost /> : null}
            {kiroween ? (
              <span className="kw-ready-label">
                <span className="kw-ready-pill">
                  <Sparkles size={15} />
                  <span style={{ fontSize: 16, fontWeight: 700 }}>开始扫描</span>
                </span>
              </span>
            ) : (
              <>
                <span className="ready-orb-sheen" aria-hidden="true" />
                <span className="ready-orb-icon" aria-hidden="true">
                  <Sparkles size={28} />
                </span>
                <span className="ready-orb-label">开始扫描</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="ready-highlights" aria-label="核心特性">
        {highlights.map(({ icon: Icon, label, tint }, idx) => (
          <div
            key={label}
            className="ready-highlight-pill"
            style={{ '--pill-index': idx, '--pill-tint': tint } as CSSProperties}
          >
            <span className="ready-highlight-icon" aria-hidden="true">
              <Icon size={13} />
            </span>
            <span>{label}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
