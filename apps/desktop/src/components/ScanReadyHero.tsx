import { Cpu, Layers, ShieldCheck, Sparkles } from 'lucide-react';
import { useRef } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useI18n } from '../i18n';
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
  const { locale, t } = useI18n();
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

  const trash = trashName(platform, locale);
  const highlights = [
    { icon: Cpu, label: t('hero.ready.highlight.clients'), tint: 'var(--fill-link)' },
    { icon: Layers, label: t('hero.ready.highlight.tiers'), tint: 'var(--fill-excluded)' },
    { icon: ShieldCheck, label: t('hero.ready.highlight.trashOnly', { trash }), tint: 'var(--fill-recommended)' },
  ];

  return (
    <section className="hero-center-stage ready-hero-stage" data-testid="scan-ready-hero">
      <div className="ready-hero-head">
        <h1 className="ready-hero-title">{t('hero.ready.title')}</h1>
        <p className="ready-hero-desc">
          {t('hero.ready.subtitle', { trash })}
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
                  <span style={{ fontSize: 16, fontWeight: 700 }}>{t('hero.ready.cta')}</span>
                </span>
              </span>
            ) : (
              <>
                <span className="ready-orb-sheen" aria-hidden="true" />
                <span className="ready-orb-icon" aria-hidden="true">
                  <Sparkles size={28} />
                </span>
                <span className="ready-orb-label">{t('hero.ready.cta')}</span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="ready-highlights" aria-label={t('hero.ready.highlightsAria')}>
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
