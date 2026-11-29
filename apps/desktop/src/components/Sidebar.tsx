import { EyeOff, FolderPlus, Shield, Sparkles, TrendingUp, X } from 'lucide-react';
import type { CSSProperties } from 'react';
import { extractCustomDirectoryId, formatBytes } from '../lib/format';
import { accentColorForToken, EXCLUDED_ACCENT_FILL, EXCLUDED_ACCENT_TEXT, RECOMMENDATION_TEXT } from '../lib/theme';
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
  diskCapacity,
  diskUnavailable,
  lastScanTime,
  platform,
  effectiveTheme,
}: SidebarProps) {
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
    <aside className="sidebar" aria-label="主导航侧栏">
      <div className="sidebar-header" data-tauri-drag-region>
        <div className={`brand-emblem ${isScanning ? 'scanning' : ''}`} aria-hidden="true" style={{ pointerEvents: 'none' }}>
          <Sparkles size={13} />
        </div>
        <span className="brand-title" style={{ pointerEvents: 'none' }}>AI Cleaner</span>
      </div>

      <nav className="sidebar-scroll">
        <div className="sidebar-section-header">
          <span>总览</span>
        </div>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'allClients' ? 'selected' : ''}`}
          style={{ '--tile-tint': 'var(--fill-recommended)' } as CSSProperties}
          onClick={() => onSelect({ kind: 'allClients' })}
          data-testid="nav-all-clients"
        >
          <Sparkles size={16} style={{ color: 'var(--fill-recommended)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">空间总览</span>
          {overviewProtectedOnly ? (
            <Shield size={13} style={{ color: 'var(--fill-risk)' }} aria-label="仅受保护数据" />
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
          title={`累计已清理 ${formatBytes(historicalFreedBytes)}`}
        >
          <TrendingUp size={16} style={{ color: 'var(--chart-2)', flexShrink: 0 }} />
          <span className="sidebar-tile-title">清理记录</span>
          <span
            className="sidebar-tile-meta mono-num"
            style={historicalFreedBytes > 0 ? { color: RECOMMENDATION_TEXT.recommended, fontWeight: 600 } : undefined}
          >
            {historicalFreedBytes > 0 ? formatBytes(historicalFreedBytes) : '暂无'}
          </span>
        </button>

        <button
          type="button"
          className={`sidebar-tile ${selection.kind === 'excluded' ? 'selected' : ''}`}
          style={{ '--tile-tint': EXCLUDED_ACCENT_FILL } as CSSProperties}
          onClick={() => onSelect({ kind: 'excluded' })}
          data-testid="nav-excluded"
          title={excludedCount > 0 ? `已排除 ${excludedCount} 项，扫描时自动跳过` : '查看已排除的清理条目'}
        >
          <EyeOff size={16} style={{ color: EXCLUDED_ACCENT_TEXT, flexShrink: 0 }} />
          <span className="sidebar-tile-title">已排除</span>
          <span
            className="sidebar-tile-meta mono-num"
            style={excludedCount > 0 ? { color: EXCLUDED_ACCENT_TEXT, fontWeight: 600 } : undefined}
          >
            {excludedCount > 0 ? `${excludedCount} 项` : '0'}
          </span>
        </button>

        <div className="sidebar-section-header">
          <span>AI 客户端</span>
          {isScanning ? (
            <span className="mono-num">扫描中</span>
          ) : reportSummary ? (
            <span className="mono-num">{reportSummary.detectedBuiltInClientsCount}</span>
          ) : null}
        </div>

        {/* 首次扫描前的引导提示（需求 11.11）。扫描进行中不显示：分组标题已显示“扫描中”。 */}
        {!reportSummary && !isScanning && builtInClients.length === 0 ? (
          <div className="sidebar-empty-hint" data-testid="sidebar-clients-pre-scan-hint">
            扫描后将列出检测到的 AI 客户端
          </div>
        ) : reportSummary && !isScanning && builtInClients.length === 0 ? (
          <div className="sidebar-empty-hint">未检测到已安装的 AI 客户端</div>
        ) : (
          builtInClients.map((client) => {
            const isSelected =
              (selection.kind === 'client' || selection.kind === 'clientProjects') &&
              selection.clientId === client.id;
            const tint = accentColorForToken(client.accentToken);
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
                <span className="sidebar-tile-title">{client.name}</span>
                {protectedOnly ? (
                  <Shield size={13} style={{ color: 'var(--fill-risk)' }} aria-label="仅受保护数据" />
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
              <span>系统临时目录</span>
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
                  <span className="sidebar-tile-title">{client.name}</span>
                  <span className="sidebar-tile-meta mono-num">{formatBytes(client.totalSizeBytes)}</span>
                </button>
              );
            })}
          </>
        )}

        <div className="sidebar-section-header">
          <span>自定义目录</span>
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
                      title="从扫描列表移除目录（保留文件）"
                      aria-label={`移除自定义目录 ${client.name}`}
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
                  title="从扫描列表移除目录（保留文件）"
                  aria-label={`移除自定义目录 ${dir.displayName}`}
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
          <span className="sidebar-tile-title">添加目录…</span>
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
