import { Sparkles, X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { AnimationEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useI18n } from '../i18n';
import { formatBytes, stageDisplayName, trashName } from '../lib/format';
import { clamp } from '../lib/logoBroomPhysics';
import { formatShortcut } from '../lib/shortcuts';
import type { PlatformKind, ScanProgressNotification } from '../rpc/types';
import { ClientTicker } from './ClientTicker';
import { LogoScanBroom } from './LogoScanBroom';
import {
  SCAN_STAGES,
  scannerExitDuration,
  StageCapsule,
  StageLink,
  stageLinkState,
} from './OrbitalScannerHero';
import { PRESENCE_FALLBACK_SLACK_MS } from './Presence';
import { ReadyClientEcosystem } from './ScanReadyHero';

export interface LogoScanHeroProps {
  /** 是否处于扫描中（含退出前的保留态）。 */
  isScanning: boolean;
  /** 扫描已完成，正在播放整体淡出退出动画。 */
  exiting?: boolean;
  onExitComplete?: () => void;
  progress: ScanProgressNotification | null;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  onStartScan: () => void;
  onCancelScan: () => void;
}

/**
 * 浅色磨砂 / 深色极光主题下统一的「等待扫描 ⇄ 扫描中」英雄舞台。
 *
 * 居中 `<LogoScanBroom />` 在待机态与扫描态切换时保持同一个 DOM 实例不卸载，
 * 物理弹簧与 `scanBlend` 连续推进（悬停蓄力 → 启动脉冲 → 3D 轻点探扫；取消时柔顺回泊），
 * 上下标题与操作面板则以标准 Motion_System 令牌柔和过渡，兼顾丝滑转场与无障碍/测试契约。
 */
export function LogoScanHero({
  isScanning,
  exiting = false,
  onExitComplete,
  progress,
  platform,
  effectiveTheme,
  onStartScan,
  onCancelScan,
}: LogoScanHeroProps) {
  const { locale, t } = useI18n();
  const [hovering, setHovering] = useState(false);
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const onExitCompleteRef = useRef(onExitComplete);
  onExitCompleteRef.current = onExitComplete;
  const exitDoneRef = useRef(false);

  useEffect(() => {
    if (!exiting) {
      exitDoneRef.current = false;
      return;
    }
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

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    pointerRef.current.x = clamp(((event.clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
    pointerRef.current.y = clamp(((event.clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
  };

  const handlePointerLeave = () => {
    setHovering(false);
    pointerRef.current.x = 0;
    pointerRef.current.y = 0;
  };

  const scanningActive = isScanning || exiting;
  const trash = trashName(platform, locale);
  const scanShortcut = formatShortcut(platform, 'R');
  const currentStage = progress?.stage ?? 'scanningClients';
  const currentIndex = SCAN_STAGES.indexOf(currentStage);
  const revealedClients = (progress?.clients ?? []).filter(
    (c) => c.state === 'measured' && c.cleanableBytes > 0,
  );

  return (
    <section
      className={`hero-center-stage logo-hero-stage${exiting ? ' scanner-exit' : ''}`}
      data-state={exiting ? 'closed' : 'open'}
      aria-hidden={exiting || undefined}
      onAnimationEnd={handleAnimationEnd}
      data-testid={scanningActive ? 'orbital-scanner-hero' : 'scan-ready-hero'}
    >
      <div className="ready-backdrop-grid" aria-hidden="true" />

      {/* 顶部标题区：待机态与扫描态共享固定视觉重心，平滑切换 */}
      <div className="logo-hero-top">
        {scanningActive ? (
          <div key="scan-head" className="logo-hero-copy-enter" style={{ textAlign: 'center' }}>
            <h2 className="logo-scan-title">{t('hero.scanning.title')}</h2>
            <div className="mono-num logo-scan-metrics">
              {t('hero.scanning.scannedPrefix', { count: progress?.scannedFileCount ?? 0 })}{' '}
              <strong style={{ color: 'var(--text-recommended)' }}>
                {formatBytes(progress?.cleanableBytes ?? 0)}
              </strong>
            </div>
          </div>
        ) : (
          <div key="ready-head" className="ready-hero-head logo-hero-copy-enter">
            <h1 className="ready-hero-title">{t('hero.ready.title')}</h1>
            <p className="ready-hero-desc">{t('hero.ready.subtitle', { trash })}</p>
          </div>
        )}
      </div>

      {/* 核心持久化 Logo 3D 探扫舞台：状态切换时绝不卸载，物理动画连续过渡 */}
      <div
        className={`logo-hero-stage-anchor${scanningActive ? ' is-scanning' : ''}`}
        onPointerEnter={() => setHovering(true)}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onClick={scanningActive ? undefined : onStartScan}
      >
        <LogoScanBroom
          scanning={scanningActive}
          hovering={!scanningActive && hovering}
          pointerRef={pointerRef}
          size={188}
        />
      </div>

      {/* 底部操作区：待机态为开始扫描按钮 + 客户端坞，扫描态为阶段胶囊 + 客户端条 + 取消按钮 */}
      <div className="logo-hero-bottom">
        {scanningActive ? (
          <div key="scan-controls" className="logo-hero-panel logo-hero-copy-enter">
            <div
              className="stage-bar"
              role="status"
              aria-label={t('hero.scanning.stageAria', { stage: stageDisplayName(currentStage, locale) })}
            >
              {SCAN_STAGES.map((stage, idx) => (
                <Fragment key={stage}>
                  {idx > 0 ? <StageLink state={stageLinkState(idx - 1, currentIndex)} kiroween={false} /> : null}
                  <StageCapsule
                    stage={stage}
                    index={idx}
                    status={idx < currentIndex ? 'done' : idx === currentIndex ? 'active' : 'pending'}
                  />
                </Fragment>
              ))}
            </div>

            {revealedClients.length > 0 && (
              <ClientTicker clients={revealedClients} effectiveTheme={effectiveTheme} />
            )}

            <button
              type="button"
              className="btn-subtle-pill"
              onClick={onCancelScan}
              disabled={exiting}
              data-testid="cancel-scan-button"
            >
              <X size={13} />
              <span>{t('hero.scanning.cancel')}</span>
            </button>
          </div>
        ) : (
          <div key="ready-controls" className="logo-hero-panel logo-hero-copy-enter">
            <button
              type="button"
              className="logo-ready-cta-btn"
              onClick={onStartScan}
              onPointerEnter={() => setHovering(true)}
              onPointerLeave={handlePointerLeave}
              data-testid="start-scan-button"
            >
              <Sparkles size={15} strokeWidth={2.2} aria-hidden="true" />
              <span>{t('hero.ready.cta')}</span>
              <span className="logo-ready-kbd" aria-hidden="true">
                {scanShortcut}
              </span>
            </button>
            <ReadyClientEcosystem platform={platform} resolvedScheme={effectiveTheme} />
          </div>
        )}
      </div>
    </section>
  );
}
