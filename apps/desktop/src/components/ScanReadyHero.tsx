import { Sparkles } from 'lucide-react';
import { trashName } from '../lib/format';
import type { PlatformKind } from '../rpc/types';
import type { ThemeKey } from '../lib/themes';
import { KiroGhost } from './decorations/KiroweenScanner';

interface ScanReadyHeroProps {
  platform: PlatformKind;
  onStartScan: () => void;
  /** 当前 data-theme-key；为 kiroween 时光球换成 Kiro 幽灵主角。 */
  themeKey?: ThemeKey;
}

export function ScanReadyHero({
  platform,
  onStartScan,
  themeKey,
}: ScanReadyHeroProps) {
  const kiroween = themeKey === 'kiroween';
  return (
    <section className="hero-center-stage" data-testid="scan-ready-hero">
      <div style={{ textAlign: 'center', maxWidth: 620, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h1 style={{ margin: 0, fontSize: 25, fontWeight: 700, letterSpacing: '-0.02em' }}>
          扫描本机 AI 客户端空间
        </h1>
        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
          识别缓存、日志、会话记录与临时文件，高风险项默认不勾选，清理仅移入系统{trashName(platform)}。
        </p>
      </div>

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
            <Sparkles size={28} />
            <span style={{ fontSize: 16, fontWeight: 700 }}>开始扫描</span>
          </>
        )}
      </button>
    </section>
  );
}
