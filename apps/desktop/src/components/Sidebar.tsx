import { ArrowUpCircle, Blocks, ChevronDown, ChevronUp, EyeOff, FolderGit2, Loader2, Puzzle, Shield, Sparkles, TrendingUp, Wrench } from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import type { AppExtensionPage, AppSelection } from '../appExtensions';
import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import {
  accentColorForToken,
  clientAccentById,
  EXCLUDED_ACCENT_FILL,
  EXCLUDED_ACCENT_TEXT,
  RECOMMENDATION_TEXT,
} from '../lib/theme';
import type {
  ClientSummaryDTO,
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
  loadingDevCache?: boolean;
  loadingInventory?: boolean;
  reportSummary: ReportSummaryDTO | null;
  clients: ClientSummaryDTO[];
  historicalFreedBytes: number;
  excludedCount: number;
  inventoryCount?: number;
  devCacheTotalBytes?: number;
  pluginCount?: number;
  diskCapacity: DiskCapacityDTO | null;
  diskUnavailable: boolean;
  lastScanTime: string;
  platform: PlatformKind;
  appVersion?: string;
  effectiveTheme: 'light' | 'dark';
  onCheckUpdates?: () => void;
  isCheckingUpdates?: boolean;
  checkUpdatesDisabled?: boolean;
}

function formatOverviewBytes(reportSummary: ReportSummaryDTO | null): string {
  if (!reportSummary) return '';
  if (reportSummary.totalSizeBytes > 0) return formatBytes(reportSummary.totalSizeBytes);
  return reportSummary.protectedSizeBytes > 0 ? '' : '0 B';
}

const DEFAULT_VISIBLE_CLIENTS = 6;

export function Sidebar({
  selection,
  onSelect,
  extensionPages,
  isScanning,
  loadingDevCache = false,
  loadingInventory = false,
  reportSummary,
  clients,
  historicalFreedBytes,
  excludedCount,
  inventoryCount = 0,
  devCacheTotalBytes = 0,
  pluginCount = 0,
  diskCapacity,
  diskUnavailable,
  lastScanTime,
  platform,
  appVersion,
  effectiveTheme,
  onCheckUpdates,
  isCheckingUpdates = false,
  checkUpdatesDisabled = false,
}: SidebarProps) {
  const { locale, t, localizeClientName } = useI18n();
  const [clientsExpanded, setClientsExpanded] = useState(false);
  const builtInClients = clients.filter((c) => c.kind === 'builtInClient');
  const tempClients = clients.filter((c) => c.kind === 'otherAITemp' || c.kind === 'unattributedTemp');

  const selectedClientIndex =
    selection.kind === 'client'
      ? builtInClients.findIndex((c) => c.id === selection.clientId)
      : -1;
  const shouldShowAllClients =
    clientsExpanded || builtInClients.length <= DEFAULT_VISIBLE_CLIENTS || selectedClientIndex >= DEFAULT_VISIBLE_CLIENTS;
  const visibleBuiltInClients = shouldShowAllClients
    ? builtInClients
    : builtInClients.slice(0, DEFAULT_VISIBLE_CLIENTS);
  const hiddenClientCount = Math.max(0, builtInClients.length - visibleBuiltInClients.length);

  const overviewBytesText = formatOverviewBytes(reportSummary);

  const overviewProtectedOnly = Boolean(
    reportSummary && reportSummary.totalSizeBytes === 0 && reportSummary.protectedSizeBytes > 0
  );

  return (
    <aside className="sidebar" aria-label={t('sidebar.ariaLabel')}>
      <div className="sidebar-header" data-tauri-drag-region>
        <div className={`brand-emblem ${isScanning ? 'scanning' : ''}`} aria-hidden="true" style={{ pointerEvents: 'none' }}>
          <img
            className="brand-emblem-img"
            src={`${import.meta.env.BASE_URL}app-icon.png`}
            alt=""
            width={32}
            height={32}
            draggable={false}
          />
        </div>
        <span className="brand-title" style={{ pointerEvents: 'none' }}>AI Cleaner</span>
        {appVersion && (
          <span
            className="brand-version mono-num"
            style={{ pointerEvents: 'none' }}
            data-testid="sidebar-app-version"
          >
            v{appVersion}
          </span>
        )}
      </div>

      <nav className="sidebar-scroll">
        <div className="sidebar-section-header">
          <span>{t('sidebar.section.cleanup')}</span>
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
          {isScanning ? (
            <Loader2 size={13} className="spin-icon sidebar-tile-spinner" aria-hidden="true" data-testid="nav-all-clients-loading" />
          ) : overviewProtectedOnly ? (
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
          {isScanning ? (
            <Loader2 size={13} className="spin-icon sidebar-tile-spinner" aria-hidden="true" data-testid="nav-project-space-loading" />
          ) : reportSummary && (reportSummary.projectSpaceSizeBytes ?? 0) > 0 ? (
            <span className="sidebar-tile-meta mono-num" data-testid="nav-project-space-meta">
              {formatBytes(reportSummary.projectSpaceSizeBytes ?? 0)}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'devCache' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--chart-1)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'devCache' })}
          data-testid="nav-dev-cache"
          title={t('sidebar.nav.devCacheTitle')}
        >
          <Wrench size={16} style={{ color: 'var(--chart-1)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">{t('sidebar.nav.devCache')}</span>
          {loadingDevCache ? (
            <Loader2 size={13} className="spin-icon sidebar-tile-spinner" aria-hidden="true" data-testid="nav-dev-cache-loading" />
          ) : devCacheTotalBytes > 0 ? (
            <span className="sidebar-tile-meta mono-num" data-testid="nav-dev-cache-meta">
              {formatBytes(devCacheTotalBytes)}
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
          {loadingInventory ? (
            <Loader2 size={13} className="spin-icon sidebar-tile-spinner" aria-hidden="true" data-testid="nav-inventory-loading" />
          ) : inventoryCount > 0 ? (
            <span className="sidebar-tile-meta mono-num" data-testid="nav-inventory-badge">
              {inventoryCount}
            </span>
          ) : null}
        </button>

        {reportSummary && !isScanning && (
          <>
            <div className="sidebar-section-header">
              <span>{t('sidebar.section.clients')}</span>
              <span className="mono-num">{reportSummary.detectedBuiltInClientsCount}</span>
            </div>

            {builtInClients.length === 0 ? (
              <div className="sidebar-empty-hint">{t('sidebar.clients.noneDetected')}</div>
            ) : (
              <>
                {visibleBuiltInClients.map((client) => {
                  const isSelected =
                    selection.kind === 'client' && selection.clientId === client.id;
                  const tint = clientAccentById(client.id) || accentColorForToken(client.accentToken);
                  const protectedOnly = client.totalSizeBytes === 0 && client.protectedSizeBytes > 0;
                  return (
                    <button
                      key={client.id}
                      type="button"
                      className={`sidebar-tile sidebar-tile-compact ${isSelected ? 'selected' : ''}`}
                      style={{ '--tile-tint': tint } as CSSProperties}
                      onClick={() => onSelect({ kind: 'client', clientId: client.id })}
                      data-testid={`nav-client-${client.id}`}
                    >
                      <ClientLogo clientId={client.id} effectiveTheme={effectiveTheme} size={16} />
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
                })}
                {builtInClients.length > DEFAULT_VISIBLE_CLIENTS && (
                  <button
                    type="button"
                    className="sidebar-clients-toggle"
                    onClick={() => setClientsExpanded((prev) => !prev)}
                    data-testid="sidebar-clients-toggle"
                  >
                    {shouldShowAllClients ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                    <span>
                      {shouldShowAllClients
                        ? t('sidebar.clients.showLess')
                        : t('sidebar.clients.showMore', { count: hiddenClientCount })}
                    </span>
                  </button>
                )}
              </>
            )}
          </>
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
                  className={`sidebar-tile sidebar-tile-compact ${isSelected ? 'selected' : ''}`}
                  style={{ '--tile-tint': tint } as CSSProperties}
                  onClick={() => onSelect({ kind: 'client', clientId: client.id })}
                  data-testid={`nav-client-${client.id}`}
                >
                  <ClientLogo clientId={client.id} effectiveTheme={effectiveTheme} size={16} />
                  <span className="sidebar-tile-title">{localizeClientName(client.id, client.name)}</span>
                  <span className="sidebar-tile-meta mono-num">{formatBytes(client.totalSizeBytes)}</span>
                </button>
              );
            })}
          </>
        )}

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
      </nav>

      <div className="sidebar-utility-dock" role="navigation" aria-label={t('sidebar.utility.ariaLabel')} data-testid="sidebar-utility-dock">
        <button
          type="button"
          className={`sidebar-utility-btn ${selection.kind === 'plugins' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--chart-3)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'plugins' })}
          data-testid="nav-plugins"
          title={t('nav.plugins')}
        >
          <span className="sidebar-utility-icon-wrap">
            <Puzzle size={14} style={{ color: 'var(--chart-3)' }} aria-hidden="true" />
            {pluginCount > 0 && (
              <span className="sidebar-utility-badge mono-num">{pluginCount}</span>
            )}
          </span>
          <span className="sidebar-utility-label">{t('sidebar.utility.pluginsShort')}</span>
        </button>

        <button
          type="button"
          className={`sidebar-utility-btn ${selection.kind === 'history' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--chart-2)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'history' })}
          data-testid="nav-history"
          title={t('sidebar.nav.historyTitle', { size: formatBytes(historicalFreedBytes) })}
        >
          <span className="sidebar-utility-icon-wrap">
            <TrendingUp size={14} style={{ color: 'var(--chart-2)' }} aria-hidden="true" />
            {historicalFreedBytes > 0 && (
              <span
                className="sidebar-utility-dot"
                style={{ background: RECOMMENDATION_TEXT.recommended }}
                aria-hidden="true"
              />
            )}
          </span>
          <span className="sidebar-utility-label">{t('sidebar.utility.historyShort')}</span>
        </button>

        <button
          type="button"
          className={`sidebar-utility-btn ${selection.kind === 'excluded' ? 'selected' : ''}`}
          style={{ '--tile-tint': EXCLUDED_ACCENT_FILL } as CSSProperties}
          onClick={() => onSelect({ kind: 'excluded' })}
          data-testid="nav-excluded"
          title={
            excludedCount > 0
              ? t('sidebar.nav.excludedTitleSome', { count: excludedCount })
              : t('sidebar.nav.excludedTitleNone')
          }
        >
          <span className="sidebar-utility-icon-wrap">
            <EyeOff size={14} style={{ color: EXCLUDED_ACCENT_TEXT }} aria-hidden="true" />
            {excludedCount > 0 && (
              <span className="sidebar-utility-badge mono-num">{excludedCount}</span>
            )}
          </span>
          <span className="sidebar-utility-label">{t('sidebar.utility.excludedShort')}</span>
        </button>

        {onCheckUpdates && (
          <button
            type="button"
            className="sidebar-utility-btn"
            style={{ '--tile-tint': 'var(--fill-link)' } as CSSProperties}
            onClick={onCheckUpdates}
            disabled={checkUpdatesDisabled}
            data-testid="nav-check-updates"
            title={t('sidebar.utility.updateTitle')}
          >
            <span className="sidebar-utility-icon-wrap">
              {isCheckingUpdates ? (
                <Loader2 size={14} className="spin-icon" style={{ color: 'var(--fill-link)' }} aria-hidden="true" />
              ) : (
                <ArrowUpCircle size={14} style={{ color: 'var(--fill-link)' }} aria-hidden="true" />
              )}
            </span>
            <span className="sidebar-utility-label">{t('sidebar.utility.updateShort')}</span>
          </button>
        )}
      </div>

      <DiskUsageFooter
        capacity={diskCapacity}
        unavailable={diskUnavailable}
        lastScanTime={lastScanTime}
        platform={platform}
      />
    </aside>
  );
}
