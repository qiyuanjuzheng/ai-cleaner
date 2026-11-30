import { Check, Sparkles, X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { AnimationEvent } from 'react';
import { useI18n } from '../i18n';
import { formatBytes, stageDisplayName } from '../lib/format';
import type { ScanProgressNotification, ScanStage } from '../rpc/types';
import { ClientTicker } from './ClientTicker';
import { prefersReducedMotion, REDUCED_MOTION_FADE_MS } from '../lib/motion';
import { PRESENCE_FALLBACK_SLACK_MS } from './Presence';
import { GhostOrbits } from './decorations/KiroweenScanner';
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
  const { locale } = useI18n();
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
      <span>{stageDisplayName(stage, locale)}</span>
    </div>
  );
}

/** 连接线第 i 段（胶囊 i 与 i+1 之间）：当前阶段之前已走完，当前阶段正在推进。 */
function linkState(segment: number, currentIndex: number): 'done' | 'active' | 'pending' {
  return segment < currentIndex ? 'done' : segment === currentIndex ? 'active' : 'pending';
}
/** Kiroween：胶囊之间的进度线；填充层用 scaleX 过渡，活动段轻微呼吸。 */
function StageLink({ state }: { state: 'done' | 'active' | 'pending' }) {
  return (
    <span className="kw-stage-link" aria-hidden="true" data-testid="kw-stage-link" data-state={state}>
      <span className={`kw-stage-link-fill ${state}`} />
    </span>
  );
}
interface OrbitalScannerHeroProps {
  progress: ScanProgressNotification | null;
  /** 客户端 Logo 变体；Kiroween 的 scheme 恒为 dark，因此使用深色变体（需求 6.6）。 */
  effectiveTheme: 'light' | 'dark';
  /** 当前 data-theme-key；为 kiroween 时显示 Kiro 幽灵、扫描弧与轨道幽灵。 */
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
  const { locale, t } = useI18n();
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

  const kiroween = themeKey === 'kiroween';
  const currentStage = progress?.stage ?? 'scanningClients';
  const currentIndex = STAGES.indexOf(currentStage);
  // 只在发现集合变化时才有新数组，进度刷新只改已有卡片的体积文本。
  const revealedClients = (progress?.clients ?? []).filter(
    (c) => c.state === 'measured' && c.cleanableBytes > 0
  );
  return (
    <section
      className={`hero-center-stage${exiting ? ' scanner-exit' : ''}`}
      data-state={exiting ? 'closed' : 'open'}
      aria-hidden={exiting || undefined}
      onAnimationEnd={handleAnimationEnd}
      data-testid="orbital-scanner-hero"
    >
      <div className={`orbital-ring-wrap${kiroween ? ' kw-scan-wrap' : ''}`} aria-hidden="true">
        {/* Kiroween：Kiro 幽灵居中，外绕渐变扫描弧与 4 只椭圆轨道上的小幽灵（近大远小）。 */}
        {kiroween ? (
          <GhostOrbits />
        ) : (
          <>
            <div className="orbital-ring-outer" />
            <div className="orbital-ring-inner" />
          </>
        )}
        {!kiroween && <div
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
        </div>}
      </div>

      <div style={{ textAlign: 'center' }}>
        <h2 style={{ margin: '0 0 4px', fontSize: 19, fontWeight: 700 }}>{t('hero.scanning.title')}</h2>
        <div className="mono-num" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
          {t('hero.scanning.scannedPrefix', { count: progress?.scannedFileCount ?? 0 })}{' '}
          <strong style={{ color: 'var(--text-recommended)' }}>
            {formatBytes(progress?.cleanableBytes ?? 0)}
          </strong>
        </div>
      </div>

      <div className="stage-bar" role="status" aria-label={t('hero.scanning.stageAria', { stage: stageDisplayName(currentStage, locale) })}>
        {STAGES.map((stage, idx) => (
          <Fragment key={stage}>
            {kiroween && idx > 0 ? <StageLink state={linkState(idx - 1, currentIndex)} /> : null}
            <StageCapsule
              stage={stage}
              index={idx}
              status={idx < currentIndex ? 'done' : idx === currentIndex ? 'active' : 'pending'}
            />
          </Fragment>
        ))}
      </div>

      {revealedClients.length > 0 && <ClientTicker clients={revealedClients} effectiveTheme={effectiveTheme} />}
      <button
        type="button"
        className="btn-subtle-pill"
        onClick={onCancel}
        disabled={exiting}
        data-testid="cancel-scan-button"
      >
        <X size={13} />
        <span>{t('hero.scanning.cancel')}</span>
      </button>
    </section>
  );
}
