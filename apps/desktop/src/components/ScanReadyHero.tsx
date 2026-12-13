import { GitBranch, HardDrive, Layers, Sparkles } from 'lucide-react';
import { useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useI18n } from '../i18n';
import { trashName } from '../lib/format';
import { clamp } from '../lib/logoBroomPhysics';
import { formatShortcut } from '../lib/shortcuts';
import { clientAccentById } from '../lib/theme';
import type { ThemeKey } from '../lib/themes';
import type { PlatformKind } from '../rpc/types';
import { ClientLogo } from './ClientLogo';
import { KiroGhost } from './decorations/KiroweenScanner';
import { LogoScanBroom } from './LogoScanBroom';

interface ScanReadyHeroProps {
  platform: PlatformKind;
  onStartScan: () => void;
  /** 当前 data-theme-key；为 kiroween 时光球换成 Kiro 幽灵主角。 */
  themeKey?: ThemeKey;
  /** 当前生效明暗方案，用于客户端 Logo 浅/深色变体。 */
  effectiveTheme?: 'light' | 'dark';
}

/** 首页展示的代表性 AI 客户端官方图标，其余以“更多”收纳。 */
export const SHOWCASE_CLIENTS: ReadonlyArray<{ id: string; name: string }> = [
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

/** 首页底部 AI 客户端图标坞与核心亮点脚注（供 ScanReadyHero 与 LogoScanHero 共享）。 */
export function ReadyClientEcosystem({
  platform,
  resolvedScheme,
}: {
  platform: PlatformKind;
  resolvedScheme: 'light' | 'dark';
}) {
  const { locale, t } = useI18n();
  const trash = trashName(platform, locale);
  const centerIdx = (SHOWCASE_CLIENTS.length - 1) / 2;

  return (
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
          aria-label={t('hero.ready.moreClientsAria')}
        >
          <span className="ready-client-more-num">{t('hero.ready.moreClientsBadge')}</span>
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
  const [hovering, setHovering] = useState(false);
  const pointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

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

  const trash = trashName(platform, locale);
  const scanShortcut = formatShortcut(platform, 'R');

  return (
    <section className="hero-center-stage ready-hero-stage" data-testid="scan-ready-hero">
      <div className="ready-backdrop-grid" aria-hidden="true" />

      <div className="ready-hero-head">
        <h1 className="ready-hero-title">{t('hero.ready.title')}</h1>
        <p className="ready-hero-desc">{t('hero.ready.subtitle', { trash })}</p>
        <div className="ready-domains-strip" aria-label={t('hero.ready.domainsAria')} data-testid="ready-domains-strip">
          <span className="ready-domain-pill">
            <Sparkles size={12} aria-hidden="true" />
            <span>{t('hero.ready.domain.clients')}</span>
          </span>
          <span className="ready-domain-pill">
            <HardDrive size={12} aria-hidden="true" />
            <span>{t('hero.ready.domain.devCache')}</span>
          </span>
          <span className="ready-domain-pill">
            <Layers size={12} aria-hidden="true" />
            <span>{t('hero.ready.domain.inventory')}</span>
          </span>
          <span className="ready-domain-pill">
            <GitBranch size={12} aria-hidden="true" />
            <span>{t('hero.ready.domain.worktrees')}</span>
          </span>
        </div>
      </div>

      {kiroween ? (
        <div className="ready-orb-stage is-kiroween">
          <div className="ready-orb-magnet">
            <button
              type="button"
              className="ready-orb-btn"
              onClick={onStartScan}
              data-testid="start-scan-button"
              data-kiro-ghost
            >
              <KiroGhost />
              <span className="kw-ready-label">
                <span className="kw-ready-pill">
                  <Sparkles size={15} />
                  <span style={{ fontSize: 16, fontWeight: 700 }}>{t('hero.ready.cta')}</span>
                </span>
              </span>
            </button>
          </div>
        </div>
      ) : (
        <div
          className="logo-ready-trigger-wrap"
          onPointerEnter={() => setHovering(true)}
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
        >
          <div className="logo-hero-stage-anchor" onClick={onStartScan}>
            <LogoScanBroom scanning={false} hovering={hovering} pointerRef={pointerRef} size={188} />
          </div>
          <button
            type="button"
            className="logo-ready-cta-btn"
            onClick={onStartScan}
            data-testid="start-scan-button"
          >
            <Sparkles size={15} strokeWidth={2.2} aria-hidden="true" />
            <span>{t('hero.ready.cta')}</span>
            <span className="logo-ready-kbd" aria-hidden="true">
              {scanShortcut}
            </span>
          </button>
        </div>
      )}

      <ReadyClientEcosystem platform={platform} resolvedScheme={resolvedScheme} />
    </section>
  );
}
