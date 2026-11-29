import { Check, Sparkles, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { AnimationEvent } from 'react';
import { formatBytes, stageDisplayName } from '../lib/format';
import type { ScanProgressNotification, ScanStage } from '../rpc/types';
import { ClientLogo } from './ClientLogo';
import { prefersReducedMotion, REDUCED_MOTION_FADE_MS } from '../lib/motion';
import { PRESENCE_FALLBACK_SLACK_MS } from './Presence';
import { BatOrbits } from './decorations/KiroweenScanner';
import type { ThemeKey } from '../lib/themes';

const STAGES: ScanStage[] = ['scanningClients', 'analyzingCacheFiles', 'tallyingCleanableSpace'];

/** 扫描完成后扫描器缩放至 0.96 并淡出的时长（需求 9.10），与 motion.css 的 .scanner-exit 一致。 */
export const SCANNER_EXIT_MS = 200;

/** 当前偏好下扫描器退出动画的时长；Reduced_Motion 下为 100 ms 淡出。 */
export function scannerExitDuration(reduced: boolean = prefersReducedMotion()): number {
  return reduced ? REDUCED_MOTION_FADE_MS : SCANNER_EXIT_MS;
}

type StageStatus = 'done' | 'active' | 'pending';

/**
 * 阶段胶囊（需求 9.10）：状态变化时写入交替的 data-pulse="a|b"，
 * 由 motion.css 播放 220 ms 的缩放脉冲；背景色由 .stage-capsule 的过渡渐变。
 * 首次挂载不脉冲。
 */
function StageCapsule({ stage, index, status }: { stage: ScanStage; index: number; status: StageStatus }) {
  const [seenStatus, setSeenStatus] = useState(status);
  const [pulse, setPulse] = useState<'a' | 'b' | undefined>(undefined);
  // 渲染期调整：状态变化的同一帧即开始脉冲。
  if (status !== seenStatus) {
    setSeenStatus(status);
    setPulse((prev) => (prev === 'a' ? 'b' : 'a'));
  }

  return (
    <div className={`stage-capsule ${status}`} data-pulse={pulse} data-testid={`stage-capsule-${stage}`}>
      <span
        style={{
          width: 15,
          height: 15,
          borderRadius: '50%',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 9,
          fontWeight: 700,
          // 已完成：品牌渐变 + --brand-on（各主题均按按钮对比度验证）；
          // 进行中：卡片底色 + --text-link 数字 + --fill-link 描边，文本对比度在各主题均 ≥ 4.5。
          background:
            status === 'done'
              ? 'var(--brand-gradient)'
              : status === 'active'
                ? 'var(--surface-1)'
                : 'var(--surface-muted)',
          boxShadow: status === 'active' ? 'inset 0 0 0 1.5px var(--fill-link)' : undefined,
          color:
            status === 'done'
              ? 'var(--brand-on)'
              : status === 'active'
                ? 'var(--text-link)'
                : 'var(--text-tertiary)',
        }}
      >
        {status === 'done' ? <Check size={9} strokeWidth={3} /> : index + 1}
      </span>
      <span>{stageDisplayName(stage)}</span>
    </div>
  );
}

interface OrbitalScannerHeroProps {
  progress: ScanProgressNotification | null;
  /** 客户端 Logo 变体；Kiroween 的 scheme 恒为 dark，因此使用深色变体（需求 6.6）。 */
  effectiveTheme: 'light' | 'dark';
  /** 当前 data-theme-key；为 kiroween 时显示蝙蝠轨道。 */
  themeKey?: ThemeKey;
  onCancel: () => void;
  /** 扫描已完成：播放退出动画（缩放至 0.96 并淡出），结束后调用 onExitComplete。 */
  exiting?: boolean;
  onExitComplete?: () => void;
}

export function OrbitalScannerHero({
  progress,
  effectiveTheme,
  themeKey,
  onCancel,
  exiting = false,
  onExitComplete,
}: OrbitalScannerHeroProps) {
  const onExitCompleteRef = useRef(onExitComplete);
  onExitCompleteRef.current = onExitComplete;
  const exitDoneRef = useRef(false);

  useEffect(() => {
    if (!exiting) {
      exitDoneRef.current = false;
      return;
    }
    // animationend 丢失（例如 jsdom 或窗口隐藏）时的兜底。
    const timer = setTimeout(() => {
      if (exitDoneRef.current) return;
      exitDoneRef.current = true;
      onExitCompleteRef.current?.();
    }, scannerExitDuration() + PRESENCE_FALLBACK_SLACK_MS);
    return () => clearTimeout(timer);
  }, [exiting]);

  const handleAnimationEnd = (event: AnimationEvent<HTMLElement>) => {
    if (!exiting || event.target !== event.currentTarget || exitDoneRef.current) return;
    exitDoneRef.current = true;
    onExitCompleteRef.current?.();
  };

  const currentStage = progress?.stage ?? 'scanningClients';
  const currentIndex = STAGES.indexOf(currentStage);
  const revealedClients = (progress?.clients ?? [])
    .filter((c) => c.state === 'measured' && (c.cleanableBytes > 0 || c.itemCount > 0))
    .slice(-5);

  return (
    <section
      className={`hero-center-stage${exiting ? ' scanner-exit' : ''}`}
      data-state={exiting ? 'closed' : 'open'}
      aria-hidden={exiting || undefined}
      onAnimationEnd={handleAnimationEnd}
      data-testid="orbital-scanner-hero"
    >
      <div className="orbital-ring-wrap" aria-hidden="true">
        {/* Kiroween：两条轨道环替换为 3 只以不同半径与速度绕行的蝙蝠（需求 6.10）。 */}
        {themeKey === 'kiroween' ? (
          <BatOrbits />
        ) : (
          <>
            <div className="orbital-ring-outer" />
            <div className="orbital-ring-inner" />
          </>
        )}
        <div
          style={{
            width: 82,
            height: 82,
            borderRadius: '50%',
            background:
              'linear-gradient(135deg, color-mix(in srgb, var(--brand-glow) 50%, transparent), color-mix(in srgb, var(--fill-link) 18%, transparent))',
            border: '1px solid var(--border-rim)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--fill-recommended)',
          }}
        >
          <Sparkles size={28} />
        </div>
      </div>

      <div style={{ textAlign: 'center' }}>
        <h2 style={{ margin: '0 0 4px', fontSize: 19, fontWeight: 700 }}>正在扫描 AI 客户端空间…</h2>
        <div className="mono-num" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
          已扫描 {progress?.scannedFileCount ?? 0} 个文件 · 已发现可清理{' '}
          <strong style={{ color: 'var(--text-recommended)' }}>
            {formatBytes(progress?.cleanableBytes ?? 0)}
          </strong>
        </div>
      </div>

      <div className="stage-bar" role="status" aria-label={`当前阶段：${stageDisplayName(currentStage)}`}>
        {STAGES.map((stage, idx) => (
          <StageCapsule
            key={stage}
            stage={stage}
            index={idx}
            status={idx < currentIndex ? 'done' : idx === currentIndex ? 'active' : 'pending'}
          />
        ))}
      </div>

      {revealedClients.length > 0 && (
        <div className="ticker-row" aria-label="已发现客户端">
          {revealedClients.map((client) => (
            <div key={client.id} className="ticker-card">
              <ClientLogo clientId={client.id} effectiveTheme={effectiveTheme} size={32} />
              <span
                style={{
                  fontSize: 11.5,
                  fontWeight: 600,
                  maxWidth: '100%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {client.name}
              </span>
              <span
                className="mono-num"
                style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--text-recommended)' }}
              >
                {formatBytes(client.cleanableBytes)}
              </span>
            </div>
          ))}
        </div>
      )}

      <button
        type="button"
        className="btn-subtle-pill"
        onClick={onCancel}
        disabled={exiting}
        data-testid="cancel-scan-button"
      >
        <X size={13} />
        <span>取消扫描</span>
      </button>
    </section>
  );
}
