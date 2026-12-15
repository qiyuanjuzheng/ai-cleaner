import { Copy, FileText, Folder, Package, Terminal } from 'lucide-react';
import { localizeUninstallEntryName, type MessageKey, useI18n } from '../i18n';
import { abbreviatePath, formatBytes } from '../lib/format';
import { RECOMMENDATION_TEXT } from '../lib/theme';
import type { PlatformKind, UninstallEntryDTO, UninstallTier } from '../rpc/types';

export interface GroupedUninstallTier {
  tier: UninstallTier;
  entries: UninstallEntryDTO[];
  bytes: number;
}

const TIER_LABEL_KEY: Record<UninstallTier, MessageKey> = {
  app: 'uninstall.tier.app',
  residual: 'uninstall.tier.residual',
  userData: 'uninstall.tier.userData',
  credentials: 'uninstall.tier.credentials',
};

function renderUninstallEntryIcon(entry: UninstallEntryDTO) {
  if (entry.isPackage) return <Terminal size={13} />;
  if (entry.kind === 'appBundle') return <Package size={13} />;
  if (entry.isDirectory) return <Folder size={13} />;
  return <FileText size={13} />;
}

export interface UninstallEntryListProps {
  groups: GroupedUninstallTier[];
  platform: PlatformKind;
  onCopyText: (text: string) => void;
}

export function UninstallEntryList({ groups, platform, onCopyText }: UninstallEntryListProps) {
  const { locale, t } = useI18n();

  if (groups.length === 0) return null;

  return (
    <div
      style={{ maxHeight: 240, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}
      data-testid="uninstall-entry-list"
    >
      {groups.map((group) => (
        <div key={group.tier} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
            <strong>{t(TIER_LABEL_KEY[group.tier])}</strong>
            <span className="mono-num" style={{ color: 'var(--text-secondary)' }}>
              {t('common.itemsCount', { count: group.entries.length })}
              {group.bytes > 0 ? ` · ${formatBytes(group.bytes)}` : ''}
            </span>
          </div>

          <div className="glass-card" style={{ borderRadius: 10, overflow: 'hidden' }}>
            {group.entries.map((entry, idx) => {
              const isDanger = entry.tier === 'credentials';
              return (
                <div
                  key={entry.id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    padding: '7px 10px',
                    borderBottom: idx < group.entries.length - 1 ? '1px solid var(--divider)' : 'none',
                    background: isDanger ? 'var(--surface-selected-risk)' : 'transparent',
                  }}
                >
                  <span
                    style={{
                      color: isDanger ? RECOMMENDATION_TEXT.notRecommended : 'var(--text-secondary)',
                      marginTop: 2,
                      flexShrink: 0,
                    }}
                  >
                    {renderUninstallEntryIcon(entry)}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                      <span style={{ fontWeight: 500 }}>
                        {localizeUninstallEntryName(entry, locale)}
                      </span>
                      {(entry.isPackage || entry.isNativeUninstaller) && (
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 5px',
                            borderRadius: 4,
                            background: 'var(--surface-selected-review)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {entry.isNativeUninstaller
                            ? t('uninstall.nativeUninstallerTag')
                            : t('uninstall.packageTag')}
                        </span>
                      )}
                    </div>
                    {entry.isNativeUninstaller && entry.path && (
                      <div
                        className="mono-num"
                        style={{
                          fontSize: 11,
                          color: 'var(--text-tertiary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={entry.path}
                      >
                        {abbreviatePath(entry.path, platform)}
                      </div>
                    )}
                    {entry.commandLine ? (
                      <div
                        className="mono-num"
                        style={{
                          fontSize: 11,
                          color: 'var(--text-tertiary)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {entry.commandLine}
                        </span>
                        <button
                          type="button"
                          className="row-action-btn"
                          title={t('uninstall.copyCmd')}
                          onClick={() => onCopyText(entry.commandLine!)}
                        >
                          <Copy size={11} />
                        </button>
                      </div>
                    ) : (
                      entry.path && (
                        <div
                          className="mono-num"
                          style={{
                            fontSize: 11,
                            color: 'var(--text-tertiary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={entry.path}
                        >
                          {abbreviatePath(entry.path, platform)}
                        </div>
                      )
                    )}
                  </div>
                  <span
                    className="mono-num"
                    style={{ fontSize: 12, color: 'var(--text-secondary)', flexShrink: 0 }}
                  >
                    {entry.isPackage ? t('uninstall.cliLabel') : formatBytes(entry.sizeBytes)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
