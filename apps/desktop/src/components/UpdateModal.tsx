import { Download, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import type { PresenceInjectedProps } from './Presence';

export interface ReleaseNoteDTO {
  version: string;
  notes: string;
}

/** `check_for_updates` 命令的结构化返回值（Rust 侧 `UpdateCheckStatus`）。 */
export interface UpdateAvailableResult {
  status: 'update-available';
  currentVersion: string;
  version: string;
  manualDownload: boolean;
  changelog: ReleaseNoteDTO[];
}

export type UpdateCheckStatus =
  | { status: 'up-to-date'; currentVersion: string }
  | { status: 'no-endpoints' }
  | UpdateAvailableResult;

interface UpdateModalProps extends PresenceInjectedProps {
  info: UpdateAvailableResult;
  isInstalling: boolean;
  onInstall: () => void;
  onClose: () => void;
}

const NOTE_TEXT_STYLE = {
  fontSize: 12.5,
  lineHeight: 1.55,
  color: 'var(--text-secondary)',
  wordBreak: 'break-word',
} as const;

/**
 * 变更说明按行渲染。Rust 侧已清洗为纯文本并标注行型：
 * `# ` 开头为分组标题、`• ` 开头为条目，其余为普通说明。
 */
function ChangelogNotes({ notes, emptyText }: { notes: string; emptyText: string }) {
  const lines = notes.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) {
    return <div style={NOTE_TEXT_STYLE}>{emptyText}</div>;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {lines.map((line, index) => {
        if (line.startsWith('# ')) {
          return (
            <div
              key={index}
              style={{ ...NOTE_TEXT_STYLE, fontWeight: 600, color: 'var(--text-primary)' }}
            >
              {line.slice(2)}
            </div>
          );
        }
        if (line.startsWith('• ')) {
          return (
            <div key={index} style={{ display: 'flex', gap: 7, ...NOTE_TEXT_STYLE }}>
              <span aria-hidden style={{ flexShrink: 0 }}>•</span>
              <span>{line.slice(2)}</span>
            </div>
          );
        }
        return <div key={index} style={NOTE_TEXT_STYLE}>{line}</div>;
      })}
    </div>
  );
}

/** 检查更新发现新版本时弹出：当前 → 最新，并列出版本之间的变更说明。 */
export function UpdateModal({
  info,
  isInstalling,
  onInstall,
  onClose,
  'data-state': dataState,
  onAnimationEnd,
}: UpdateModalProps) {
  const { t } = useI18n();
  const busy = isInstalling;
  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={() => !busy && onClose()}
      data-testid="update-modal"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div
        className="modal-panel motion-modal-panel"
        onClick={(e) => e.stopPropagation()}
        style={{ overflow: 'hidden' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 13, flexShrink: 0 }}>
          <div
            style={{
              width: 42,
              height: 42,
              borderRadius: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              background: 'var(--surface-muted)',
              color: 'var(--cat-cache)',
            }}
          >
            <RefreshCw size={19} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>{t('updateModal.heading')}</h3>
            <div
              style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 3 }}
              data-testid="update-version-line"
            >
              {t('updateModal.currentLabel')} <span style={{ fontWeight: 600 }}>v{info.currentVersion}</span> → {t('updateModal.latestLabel')}{' '}
              <span style={{ fontWeight: 600 }}>v{info.version}</span>
            </div>
          </div>
        </div>

        <div
          style={{
            minHeight: 0,
            overflowY: 'auto',
            overscrollBehaviorY: 'contain',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            padding: '2px 2px',
          }}
          data-testid="update-changelog"
        >
          {info.changelog.map((entry) => (
            <div
              key={entry.version}
              className="glass-card"
              style={{ padding: '10px 13px', display: 'flex', flexDirection: 'column', gap: 5 }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  fontSize: 12,
                  fontWeight: 700,
                  color: 'var(--text-primary)',
                }}
              >
                v{entry.version}
                {entry.version === info.version && (
                  <span
                    style={{
                      fontSize: 10,
                      padding: '1.5px 7px',
                      borderRadius: 999,
                      fontWeight: 600,
                      background: 'var(--surface-muted)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {t('updateModal.latestBadge')}
                  </span>
                )}
              </div>
              <ChangelogNotes notes={entry.notes} emptyText={t('updateModal.noNotesShort')} />
            </div>
          ))}
        </div>

        {info.manualDownload && (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)', flexShrink: 0 }}>
            {t('updateModal.manualHint')}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, flexShrink: 0 }}>
          <button
            type="button"
            className="btn-subtle-pill"
            onClick={onClose}
            disabled={busy}
            data-testid="dismiss-update-btn"
          >
            {t('updateModal.later')}
          </button>
          <button
            type="button"
            className="btn-glow-primary"
            onClick={onInstall}
            disabled={busy}
            data-testid="install-update-btn"
            style={{ display: 'flex', alignItems: 'center', gap: 7 }}
          >
            {busy ? <Loader2 size={13} className="spin-icon" /> : info.manualDownload ? <ExternalLink size={13} /> : <Download size={13} />}
            {busy ? t('updateModal.installing') : info.manualDownload ? t('updateModal.openDownload') : t('updateModal.downloadAndInstall')}
          </button>
        </div>
      </div>
    </div>
  );
}
