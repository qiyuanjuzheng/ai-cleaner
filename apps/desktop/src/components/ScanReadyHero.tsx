import { Sparkles } from 'lucide-react';
import { useRef } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useI18n } from '../i18n';
import { trashName } from '../lib/format';
import { prefersReducedMotion } from '../lib/motion';
import { formatShortcut } from '../lib/shortcuts';
import { clientAccentById } from '../lib/theme';
import type { ThemeKey } from '../lib/themes';
import type { PlatformKind } from '../rpc/types';
import { ClientLogo } from './ClientLogo';
import { KiroGhost } from './decorations/KiroweenScanner';

interface ScanReadyHeroProps {
  platform: PlatformKind;
  onStartScan: () => void;
  /** 当前 data-theme-key；为 kiroween 时光球换成 Kiro 幽灵主角。 */
  themeKey?: ThemeKey;
  /** 当前生效明暗方案，用于客户端 Logo 浅/深色变体。 */
  effectiveTheme?: 'light' | 'dark';
}

/** 首页展示的代表性 AI 客户端官方图标（总数 42 款，其余以 +32 收纳）。 */
const SHOWCASE_CLIENTS: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'cursor', name: 'Cursor' },
  { id: 'claude-desktop', name: 'Claude' },
  { id: 'chatgpt-desktop', name: 'ChatGPT' },
  { id: 'windsurf', name: 'Windsurf' },
  { id: 'kiro', name: 'Kiro' },
  { id: 'deepseek', name: 'DeepSeek' },
  { id: 'ollama', name: 'Ollama' },
  { id: 'trae', name: 'Trae' },
  { id: 'zed', name: 'Zed' },
  { id: 'kimi', name: 'Kimi' },
];

const EXTRA_CLIENT_COUNT = 42 - SHOWCASE_CLIENTS.length;

/** 60 格精密光学表盘刻度（静态预计算，零运行时开销）。 */
const DIAL_TICKS = Array.from({ length: 60 }, (_, idx) => {
  const angle = (idx / 60) * Math.PI * 2 - Math.PI / 2;
  const major = idx % 5 === 0;
  const r1 = major ? 117 : 121;
  const r2 = 127;
  const cx = 136;
  const cy = 136;
  return {
    idx,
    major,
    x1: (cx + Math.cos(angle) * r1).toFixed(2),
    y1: (cy + Math.sin(angle) * r1).toFixed(2),
    x2: (cx + Math.cos(angle) * r2).toFixed(2),
    y2: (cy + Math.sin(angle) * r2).toFixed(2),
  };
});

function PrecisionDial() {
  return (
    <svg
      className="ready-dial-svg"
      viewBox="0 0 272 272"
      aria-hidden="true"
      focusable="false"
    >
      {/* 外侧精密 60 刻度盘 */}
      <g className="ready-dial-ticks">
        {DIAL_TICKS.map((tick) => (
          <line
            key={tick.idx}
            x1={tick.x1}
            y1={tick.y1}
            x2={tick.x2}
            y2={tick.y2}
            className={tick.major ? 'ready-dial-tick is-major' : 'ready-dial-tick'}
          />
        ))}
      </g>
      {/* 两段对称光学准星弧 */}
      <circle
        className="ready-dial-arc"
        cx="136"
        cy="136"
        r="107"
        fill="none"
        strokeDasharray="68 268"
      />
      <circle
        className="ready-dial-arc is-secondary"
        cx="136"
        cy="136"
        r="107"
        fill="none"
        strokeDasharray="36 300"
        strokeDashoffset="-178"
      />
    </svg>
  );
}

export function ScanReadyHero({
  platform,
  onStartScan,
  themeKey,
  effectiveTheme,
}: ScanReadyHeroProps) {
  const { locale, t } = useI18n();
  const kiroween = themeKey === 'kiroween';
  const resolvedScheme: 'light' | 'dark' =
    effectiveTheme ?? (themeKey === 'dark' || themeKey === 'kiroween' ? 'dark' : 'light');
  const stageRef = useRef<HTMLDivElement | null>(null);
  const magnetRef = useRef<HTMLDivElement | null>(null);

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (kiroween || prefersReducedMotion()) return;
    const node = magnetRef.current;
    const stage = stageRef.current;
    if (!node || !stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ratioX = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
    const ratioY = Math.min(Math.max((event.clientY - rect.top) / rect.height, 0), 1);
    // 圆球保持居中稳定不位移，仅让玻璃表面的镜面高光随光标柔和折射。
    node.style.setProperty('--spec-x', `${(30 + ratioX * 40).toFixed(1)}%`);
    node.style.setProperty('--spec-y', `${(18 + ratioY * 36).toFixed(1)}%`);
  };

  const handleStagePointerLeave = () => {
    const node = magnetRef.current;
    if (!node) return;
    node.style.removeProperty('--spec-x');
    node.style.removeProperty('--spec-y');
  };

  const trash = trashName(platform, locale);
  const scanShortcut = formatShortcut(platform, 'R');
  const centerIdx = (SHOWCASE_CLIENTS.length - 1) / 2;

  return (
    <section className="hero-center-stage ready-hero-stage" data-testid="scan-ready-hero">
      <div className="ready-backdrop-grid" aria-hidden="true" />

      <div className="ready-hero-head">
        <h1 className="ready-hero-title">{t('hero.ready.title')}</h1>
        <p className="ready-hero-desc">
          {t('hero.ready.subtitle', { trash })}
        </p>
      </div>

      <div
        ref={stageRef}
        className={`ready-orb-stage${kiroween ? ' is-kiroween' : ''}`}
        onPointerMove={handleStagePointerMove}
        onPointerLeave={handleStagePointerLeave}
      >
        {!kiroween && (
          <>
            <span className="ready-orb-caustic caustic-a" aria-hidden="true" />
            <span className="ready-orb-caustic caustic-b" aria-hidden="true" />
            <PrecisionDial />
            <span className="ready-orb-ring ready-orb-ring-outer" aria-hidden="true" />
          </>
        )}

        <div ref={magnetRef} className="ready-orb-magnet">
          {!kiroween && <span className="ready-orb-bezel" aria-hidden="true" />}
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
                <span className="ready-orb-refraction" aria-hidden="true" />
                <span className="ready-orb-dome-gloss" aria-hidden="true" />
                <span className="ready-orb-specular" aria-hidden="true" />
                <span className="ready-orb-rim-bounce" aria-hidden="true" />
                <span className="ready-orb-sheen" aria-hidden="true" />
                <span className="ready-orb-icon" aria-hidden="true">
                  <Sparkles size={26} strokeWidth={2.1} />
                </span>
                <span className="ready-orb-label">{t('hero.ready.cta')}</span>
                <span className="ready-orb-kbd" aria-hidden="true">
                  {scanShortcut}
                </span>
              </>
            )}
          </button>
        </div>
      </div>

      <div className="ready-ecosystem">
        <div className="ready-client-dock" aria-label={t('hero.ready.clientsDockAria')}>
          {SHOWCASE_CLIENTS.map((client, idx) => {
            const distFromCenter = Math.abs(idx - centerIdx);
            return (
              <div
                key={client.id}
                className="ready-client-chip"
                style={
                  {
                    '--chip-tint': clientAccentById(client.id),
                    '--chip-order': distFromCenter.toFixed(1),
                  } as CSSProperties
                }
                tabIndex={-1}
                aria-label={client.name}
              >
                <span className="ready-client-chip-glow" aria-hidden="true" />
                <ClientLogo clientId={client.id} effectiveTheme={resolvedScheme} size={20} />
                <span className="ready-client-tooltip" aria-hidden="true">
                  {client.name}
                </span>
              </div>
            );
          })}
          <div
            className="ready-client-chip is-more"
            style={{ '--chip-order': (centerIdx + 1).toFixed(1) } as CSSProperties}
            aria-label={t('hero.ready.moreClientsAria', { count: EXTRA_CLIENT_COUNT })}
          >
            <span className="ready-client-more-num mono-num">+{EXTRA_CLIENT_COUNT}</span>
            <span className="ready-client-tooltip" aria-hidden="true">
              {t('hero.ready.moreClientsTooltip')}
            </span>
          </div>
        </div>

        <p className="ready-footnote" aria-label={t('hero.ready.highlightsAria')}>
          <span>{t('hero.ready.highlight.clients')}</span>
          <span className="ready-footnote-dot" aria-hidden="true" />
          <span>{t('hero.ready.highlight.tiers')}</span>
          <span className="ready-footnote-dot" aria-hidden="true" />
          <span>{t('hero.ready.highlight.trashOnly', { trash })}</span>
        </p>
      </div>
    </section>
  );
}
