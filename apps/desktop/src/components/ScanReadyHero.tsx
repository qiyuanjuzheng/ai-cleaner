import { ShieldCheck, Sparkles, TrendingUp } from 'lucide-react';
import { formatBytes, trashName } from '../lib/format';
import type { PlatformKind } from '../rpc/types';
import type { ThemeKey } from '../lib/themes';
import { KiroGhost } from './decorations/KiroweenScanner';

interface ScanReadyHeroProps {
  historicalFreedBytes: number;
  platform: PlatformKind;
  onStartScan: () => void;
  onOpenHistory: () => void;
  /** 当前 data-theme-key；为 kiroween 时光球换成 Kiro 幽灵主角。 */
  themeKey?: ThemeKey;
}

export function ScanReadyHero({
  historicalFreedBytes,
  platform,
  onStartScan,
  onOpenHistory,
  themeKey,
}: ScanReadyHeroProps) {
  const kiroween = themeKey === 'kiroween';
  return (
    <section className="hero-center-stage" data-testid="scan-ready-hero">
      <div style={{ textAlign: 'center', maxWidth: 460 }}>
        <h1 style={{ margin: '0 0 6px', fontSize: 24, fontWeight: 700, letterSpacing: '-0.02em' }}>
          扫描本机 AI 客户端空间
        </h1>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
          识别缓存、日志、会话记录与临时文件，自动锁定凭据与主数据库，清理仅移入系统{trashName(platform)}。
        </p>
      </div>

      <button
        type="button"
        className="ready-orb-btn"
        onClick={onStartScan}
        data-testid="start-scan-button"
        data-kiro-ghost={kiroween || undefined}
      >
        {/* Kiroween：Kiro 幽灵在上，标签在下，脚边一只小南瓜灯；悬停/聚焦时幽灵抬升、光晕增强。 */}
        {kiroween ? <KiroGhost pumpkin /> : null}
        {kiroween ? (
          <span className="kw-ready-label">
            <span className="kw-ready-pill">
              <Sparkles size={15} />
              <span style={{ fontSize: 16, fontWeight: 700 }}>开始扫描</span>
            </span>
            <span style={{ fontSize: 11.5 }} className="kw-ready-sub">
              安全只读扫描
            </span>
          </span>
        ) : (
          <>
            <Sparkles size={28} />
            <span style={{ fontSize: 16, fontWeight: 700 }}>开始扫描</span>
            <span style={{ fontSize: 11, opacity: 0.88 }}>安全只读扫描</span>
          </>
        )}
      </button>
      {historicalFreedBytes > 0 && (
        <button
          type="button"
          className="btn-subtle-pill"
          onClick={onOpenHistory}
          data-testid="hero-open-history"
        >
          <TrendingUp size={13} style={{ color: 'var(--fill-recommended)' }} />
          <span className="mono-num">累计已清理 {formatBytes(historicalFreedBytes)}</span>
          <span style={{ color: 'var(--text-link)', fontWeight: 600 }}>查看清理记录</span>
        </button>
      )}

      <div
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 11.5,
          color: 'var(--text-tertiary)',
        }}
      >
        <ShieldCheck size={14} style={{ color: 'var(--fill-recommended)' }} />
        <span>SafetyGuard 全程防护 · 绝不执行永久删除</span>
      </div>
    </section>
  );
}
