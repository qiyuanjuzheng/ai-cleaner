import { EyeOff, FolderPlus, Puzzle, Shield, Sparkles, TrendingUp, X } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useI18n } from '../i18n';
import { extractCustomDirectoryId, formatBytes } from '../lib/format';
import {
  accentColorForToken,
  clientAccentById,
  EXCLUDED_ACCENT_FILL,
  EXCLUDED_ACCENT_TEXT,
  RECOMMENDATION_TEXT,
} from '../lib/theme';
import type {
  ClientSummaryDTO,
  CustomScanDirectoryDTO,
  DiskCapacityDTO,
  PlatformKind,
  ReportSummaryDTO,
  SidebarSelection,
} from '../rpc/types';
import { ClientLogo } from './ClientLogo';
import { DiskUsageFooter } from './DiskUsageFooter';

interface SidebarProps {
  selection: SidebarSelection;
  onSelect: (selection: SidebarSelection) => void;
  isScanning: boolean;
  reportSummary: ReportSummaryDTO | null;
  clients: ClientSummaryDTO[];
  customDirs: CustomScanDirectoryDTO[];
  onOpenAddCustom: () => void;
  onRemoveCustomDir: (id: string) => void;
  historicalFreedBytes: number;
  excludedCount: number;
  pluginCount?: number;
  diskCapacity: DiskCapacityDTO | null;
  diskUnavailable: boolean;
  lastScanTime: string;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
}

export function Sidebar({
  selection,
  onSelect,
  isScanning,
  reportSummary,
  clients,
  customDirs,
  onOpenAddCustom,
  onRemoveCustomDir,
  historicalFreedBytes,
  excludedCount,
  pluginCount = 0,
  diskCapacity,
  diskUnavailable,
  lastScanTime,
  platform,
  effectiveTheme,
}: SidebarProps) {
  const { t, localizeClientName } = useI18n();
  const builtInClients = clients.filter((c) => c.kind === 'builtInClient');
  const tempClients = clients.filter((c) => c.kind === 'otherAITemp' || c.kind === 'unattributedTemp');
  const customClients = clients.filter((c) => c.kind === 'customDirectory');

  const overviewBytesText = reportSummary
    ? reportSummary.totalSizeBytes > 0
      ? formatBytes(reportSummary.totalSizeBytes)
      : reportSummary.protectedSizeBytes > 0
        ? ''
        : '0 B'
    : '';

  const overviewProtectedOnly = Boolean(
    reportSummary && reportSummary.totalSizeBytes === 0 && reportSummary.protectedSizeBytes > 0
  );

  return (
    <aside className="sidebar" aria-label={t('sidebar.ariaLabel')}>
      <div className="sidebar-header" data-tauri-drag-region>
        <div className={`brand-emblem ${isScanning ? 'scanning' : ''}`} aria-hidden="true" style={{ pointerEvents: 'none' }}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" focusable="false">
            <path
              d="M 6.4 3.9 Q 7.25 5.75 9.1 6.6 Q 7.25 7.45 6.4 9.3 Q 5.55 7.45 3.7 6.6 Q 5.55 5.75 6.4 3.9 Z"
              fill="currentColor"
            />
            <g transform="rotate(38 12.6 12.2)">
              <rect x="10.9" y="2.8" width="3" height="7.6" rx="1.5" fill="currentColor" fillOpacity="0.92" />
              <rect x="8.8" y="9.6" width="7.2" height="2.3" rx="1.15" fill="currentColor" />
              <path
                d="M 9.1 13.1 C 9.1 12.7 9.5 12.4 10 12.4 L 14.8 12.4 C 15.3 12.4 15.7 12.7 15.7 13.1 L 17.3 18.1 C 17.6 19 16.9 19.7 15.9 19.7 L 13.9 19.7 L 13.5 16.8 C 13.4 16.2 12.9 16 12.4 16 C 11.9 16 11.4 16.2 11.3 16.8 L 10.9 19.7 L 8.9 19.7 C 7.9 19.7 7.2 19 7.5 18.1 Z"
                fill="currentColor"
                fillOpacity="0.95"
              />
            </g>
            <rect x="16.2" y="16.4" width="3.4" height="3.4" rx="1" fill="currentColor" fillOpacity="0.88" transform="rotate(14 17.9 18.1)" />
            <rect x="18.6" y="13.4" width="2.3" height="2.3" rx="0.7" fill="currentColor" fillOpacity="0.72" transform="rotate(-12 19.75 14.55)" />
          </svg>
        </div>
        <span className="brand-title" style={{ pointerEvents: 'none' }}>AI Cleaner</span>
      </div>

      <nav className="sidebar-scroll">
        <div className="sidebar-section-header">
          <span>{t('sidebar.section.overview')}</span>
        </div>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'allClients' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--fill-recommended)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'allClients' })}
          data-testid="nav-all-clients"
        >
          <Sparkles size={16} style={{ color: 'var(--fill-recommended)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('sidebar.nav.allClients')}</span>
          {overviewProtectedOnly ? (
            <Shield size={13} style={{ color: 'var(--fill-risk)' }} aria-label={t('sidebar.nav.protectedOnlyAria')} />
          ) : overviewBytesText ? (
            <span className="sidebar-tile-meta mono-num">{overviewBytesText}</span>
          ) : null}
        </button>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'history' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--chart-2)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'history' })}
          data-testid="nav-history"
          title={t('sidebar.nav.historyTitle', { size: formatBytes(historicalFreedBytes) })}
        >
          <TrendingUp size={16} style={{ color: 'var(--chart-2)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('sidebar.nav.history')}</span>
          <span
            className="sidebar-tile-meta mono-num"
            style={historicalFreedBytes > 0 ? { color: RECOMMENDATION_TEXT.recommended, fontWeight: 600 } : undefined}
          >
            {historicalFreedBytes > 0 ? formatBytes(historicalFreedBytes) : t('sidebar.nav.noneYet')}
          </span>
        </button>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'excluded' ? 'selected' : ''}`}
          style={{ '--tile-tint': EXCLUDED_ACCENT_FILL } as CSSProperties}
          onClick={() => onSelect({ kind: 'excluded' })}
          data-testid="nav-excluded"
          title={
            excludedCount > 0
              ? t('sidebar.nav.excludedTitleSome', { count: excludedCount })
              : t('sidebar.nav.excludedTitleNone')
          }
        >
          <EyeOff size={16} style={{ color: EXCLUDED_ACCENT_TEXT, flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('sidebar.nav.excluded')}</span>
          <span
            className="sidebar-tile-meta mono-num"
            style={excludedCount > 0 ? { color: EXCLUDED_ACCENT_TEXT, fontWeight: 600 } : undefined}
          >
            {excludedCount > 0 ? t('sidebar.nav.excludedCount', { count: excludedCount }) : '0'}
          </span>
        </button>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'plugins' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--chart-3)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'plugins' })}
          data-testid="nav-plugins"
        >
          <Puzzle size={16} style={{ color: 'var(--chart-3)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('nav.plugins')}</span>
          {pluginCount > 0 ? (
            <span className="sidebar-tile-meta mono-num">{pluginCount}</span>
          ) : null}
        </button>

        <div className="sidebar-section-header">
          <span>{t('sidebar.section.clients')}</span>
          {isScanning ? (
            <span className="mono-num">{t('hero.scanning.detecting')}</span>
          ) : reportSummary ? (
            <span className="mono-num">{reportSummary.detectedBuiltInClientsCount}</span>
          ) : null}
        </div>

        {/* 首次扫描前的引导提示（需求 11.11）。扫描进行中不显示：分组标题已显示“扫描中”。 */}
        {!reportSummary && !isScanning && builtInClients.length === 0 ? (
          <div className="sidebar-empty-hint" data-testid="sidebar-clients-pre-scan-hint">
            {t('sidebar.clients.preScanHint')}
          </div>
        ) : reportSummary && !isScanning && builtInClients.length === 0 ? (
          <div className="sidebar-empty-hint">{t('sidebar.clients.noneDetected')}</div>
        ) : (
          builtInClients.map((client) => {
            const isSelected =
              (selection.kind === 'client' || selection.kind === 'clientProjects') &&
              selection.clientId === client.id;
            const tint = clientAccentById(client.id) || accentColorForToken(client.accentToken);
            const protectedOnly = client.totalSizeBytes === 0 && client.protectedSizeBytes > 0;
            return (
              <button
                key={client.id}
                type="button"
                className={`sidebar-tile ${isSelected ? 'selected' : ''}`}
                style={{ '--tile-tint': tint } as CSSProperties}
                onClick={() => onSelect({ kind: 'client', clientId: client.id })}
                data-testid={`nav-client-${client.id}`}
              >
                <ClientLogo clientId={client.id} effectiveTheme={effectiveTheme} size={18} />
                <span className="sidebar-tile-title">{localizeClientName(client.id, client.name)}</span>
                {protectedOnly ? (
                  <Shield size={13} style={{ color: 'var(--fill-risk)' }} aria-label={t('sidebar.nav.protectedOnlyAria')} />
                ) : (
                  <span className="sidebar-tile-meta mono-num">
                    {formatBytes(client.totalSizeBytes)}
                  </span>
                )}
              </button>
            );
          })
        )}

        {tempClients.length > 0 && (
          <>
            <div className="sidebar-section-header">
              <span>{t('sidebar.section.temp')}</span>
            </div>
            {tempClients.map((client) => {
              const isSelected = selection.kind === 'client' && selection.clientId === client.id;
              const tint = accentColorForToken(client.accentToken);
              return (
                <button
                  key={client.id}
                  type="button"
                  className={`sidebar-tile ${isSelected ? 'selected' : ''}`}
                  style={{ '--tile-tint': tint } as CSSProperties}
                  onClick={() => onSelect({ kind: 'client', clientId: client.id })}
                  data-testid={`nav-client-${client.id}`}
                >
                  <ClientLogo clientId={client.id} effectiveTheme={effectiveTheme} size={18} />
                  <span className="sidebar-tile-title">{localizeClientName(client.id, client.name)}</span>
                  <span className="sidebar-tile-meta mono-num">{formatBytes(client.totalSizeBytes)}</span>
                </button>
              );
            })}
          </>
        )}

        <div className="sidebar-section-header">
          <span>{t('sidebar.section.custom')}</span>
          {customDirs.length > 0 && <span className="mono-num">{customDirs.length}</span>}
        </div>

        {customClients.length > 0
          ? customClients.map((client) => {
              const isSelected = selection.kind === 'client' && selection.clientId === client.id;
              const customId = extractCustomDirectoryId(client.id);
              return (
                <div key={client.id} className="sidebar-tile-row">
                  <button
                    type="button"
                    className={`sidebar-tile ${isSelected ? 'selected' : ''}`}
                    style={{ '--tile-tint': 'var(--client-accent-custom)' } as CSSProperties}
                    onClick={() => onSelect({ kind: 'client', clientId: client.id })}
                    data-testid={`nav-client-${client.id}`}
                  >
                    <FolderPlus size={16} style={{ color: 'var(--client-accent-custom)', flexShrink: 0 }} />
                    <span className="sidebar-tile-title">{client.name}</span>
                    <span className="sidebar-tile-meta mono-num">{formatBytes(client.totalSizeBytes)}</span>
                  </button>
                  {customId && (
                    <button
                      type="button"
                      className="sidebar-tile-remove"
                      title={t('sidebar.action.removeCustom')}
                      aria-label={t('sidebar.action.removeCustomAria', { name: client.name })}
                      onClick={() => onRemoveCustomDir(customId)}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              );
            })
          : customDirs.map((dir) => (
              <div key={dir.id} className="sidebar-tile-row">
                <div className="sidebar-tile" style={{ cursor: 'default' }}>
                  <FolderPlus size={15} style={{ color: 'var(--client-accent-custom)', flexShrink: 0 }} />
                  <span className="sidebar-tile-title">{dir.displayName}</span>
                </div>
                <button
                  type="button"
                  className="sidebar-tile-remove"
                  title={t('sidebar.action.removeCustom')}
                  aria-label={t('sidebar.action.removeCustomAria', { name: dir.displayName })}
                  onClick={() => onRemoveCustomDir(dir.id)}
                >
                  <X size={12} />
                </button>
              </div>
            ))}

        <button
          type="button"
          className="sidebar-tile"
          style={{ color: 'var(--text-tertiary)' }}
          onClick={onOpenAddCustom}
          data-testid="sidebar-add-custom"
        >
          <FolderPlus size={15} style={{ flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('sidebar.action.addCustom')}</span>
        </button>
      </nav>

      <DiskUsageFooter
        capacity={diskCapacity}
        unavailable={diskUnavailable}
        lastScanTime={lastScanTime}
        platform={platform}
      />
    </aside>
  );
}
