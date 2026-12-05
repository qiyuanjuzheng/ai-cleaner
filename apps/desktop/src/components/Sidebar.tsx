import { Blocks, EyeOff, FolderGit2, FolderPlus, Puzzle, Shield, Sparkles, TrendingUp, X } from 'lucide-react';
import type { CSSProperties } from 'react';
import type { AppExtensionPage, AppSelection } from '../appExtensions';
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
} from '../rpc/types';
import { ClientLogo } from './ClientLogo';
import { DiskUsageFooter } from './DiskUsageFooter';

interface SidebarProps {
  selection: AppSelection;
  onSelect: (selection: AppSelection) => void;
  extensionPages?: readonly AppExtensionPage[];
  isScanning: boolean;
  reportSummary: ReportSummaryDTO | null;
  clients: ClientSummaryDTO[];
  customDirs: CustomScanDirectoryDTO[];
  onOpenAddCustom: () => void;
  onRemoveCustomDir: (id: string) => void;
  historicalFreedBytes: number;
  excludedCount: number;
  inventoryIssueCount?: number;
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
  extensionPages,
  isScanning,
  reportSummary,
  clients,
  customDirs,
  onOpenAddCustom,
  onRemoveCustomDir,
  historicalFreedBytes,
  excludedCount,
  inventoryIssueCount = 0,
  pluginCount = 0,
  diskCapacity,
  diskUnavailable,
  lastScanTime,
  platform,
  effectiveTheme,
}: SidebarProps) {
  const { locale, t, localizeClientName } = useI18n();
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
          <img
            className="brand-emblem-img"
            src="/app-icon.png"
            alt=""
            width={32}
            height={32}
            draggable={false}
          />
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
          className={`sidebar-tile ${selection.kind === 'projectSpace' || selection.kind === 'worktrees' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--cat-sessions)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'projectSpace' })}
          data-testid="nav-project-space"
          title={
            reportSummary && (reportSummary.projectSpaceCount ?? 0) > 0
              ? `${t('projectSpace.countBadge', { count: reportSummary.projectSpaceCount ?? 0 })} · ${formatBytes(reportSummary.projectSpaceSizeBytes ?? 0)}`
              : undefined
          }
        >
          <FolderGit2 size={16} style={{ color: 'var(--cat-sessions)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('sidebar.nav.projectSpace')}</span>
          {reportSummary && (reportSummary.projectSpaceSizeBytes ?? 0) > 0 ? (
            <span className="sidebar-tile-meta mono-num" data-testid="nav-project-space-meta">
              {formatBytes(reportSummary.projectSpaceSizeBytes ?? 0)}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'inventory' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--chart-4)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'inventory' })}
          data-testid="nav-inventory"
          title={t('sidebar.nav.inventoryTitle')}
        >
          <Blocks size={16} style={{ color: 'var(--chart-4)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('sidebar.nav.inventory')}</span>
          {inventoryIssueCount > 0 ? (
            <span className="sidebar-tile-meta mono-num" data-testid="nav-inventory-badge">
              {inventoryIssueCount}
            </span>
          ) : null}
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

        {extensionPages?.map((page) => {
          const active = selection.kind === 'extension' && selection.pageId === page.id;
          return (
            <button
              key={page.id}
              type="button"
              className={`sidebar-tile ${active ? 'selected' : ''}`}
              style={{ '--tile-tint': 'var(--chart-3)' } as CSSProperties}
              aria-current={active ? 'page' : undefined}
              onClick={() => onSelect({ kind: 'extension', pageId: page.id })}
            >
              <span className="sidebar-tile-title">{page.label(locale)}</span>
            </button>
          );
        })}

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
