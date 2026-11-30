import { Download, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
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
  | { status: 'up-to-date' }
  | { status: 'no-endpoints' }
  | UpdateAvailableResult;

interface UpdateModalProps extends PresenceInjectedProps {
  info: UpdateAvailableResult;
  isInstalling: boolean;
  onInstall: () => void;
  onClose: () => void;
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
  const busy = isInstalling;
  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={() => !busy && onClose()}
      data-testid="update-modal"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="modal-panel motion-modal-panel" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 13 }}>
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
            <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>发现新版本</h3>
            <div
              style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 3 }}
              data-testid="update-version-line"
            >
              当前 <span style={{ fontWeight: 600 }}>v{info.currentVersion}</span> → 最新{' '}
              <span style={{ fontWeight: 600 }}>v{info.version}</span>
            </div>
          </div>
        </div>

        <div
          style={{
            overflowY: 'auto',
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
                    本次更新
                  </span>
                )}
              </div>
              <div
                style={{
                  fontSize: 12.5,
                  lineHeight: 1.55,
                    color: 'var(--text-secondary)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {entry.notes.trim() || '详见发布页。'}
              </div>
            </div>
          ))}
        </div>

        {info.manualDownload && (
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
            当前为 DEB/RPM 安装，需前往 GitHub Releases 下载新版安装包。
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <button
            type="button"
            className="btn-subtle-pill"
            onClick={onClose}
            disabled={busy}
            data-testid="dismiss-update-btn"
          >
            稍后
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
            {busy ? '安装中…' : info.manualDownload ? '打开下载页' : '下载并安装'}
          </button>
        </div>
      </div>
    </div>
  );
}
