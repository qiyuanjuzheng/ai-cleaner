import { AlertTriangle, Check, FileText, Folder, Loader2, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { abbreviatePath, formatBytes, recommendationDisplayName, trashName, trashRestoreHint } from '../lib/format';
import { RECOMMENDATION_FILL, RECOMMENDATION_TEXT } from '../lib/theme';
import type { CleanableItemDTO, PlatformKind, TrashPreviewResponse } from '../rpc/types';
import type { PresenceInjectedProps } from './Presence';

interface TrashConfirmationModalProps extends PresenceInjectedProps {
  preview: TrashPreviewResponse;
  platform: PlatformKind;
  isExecuting: boolean;
  staleError: string | null;
  onCancel: () => void;
  onConfirm: (acknowledgedRisk: boolean) => void;
  onRefreshPreview: () => void;
}

export function TrashConfirmationModal({
  preview,
  platform,
  isExecuting,
  staleError,
  onCancel,
  onConfirm,
  onRefreshPreview,
  'data-state': dataState,
  onAnimationEnd,
}: TrashConfirmationModalProps) {
  const { locale, t, localizeClientName, localizeItem } = useI18n();
  const [acknowledgedRisk, setAcknowledgedRisk] = useState(false);

  const trash = trashName(platform, locale);
  const riskItems = useMemo(
    () => preview.items.filter((item) => item.recommendation === 'notRecommended'),
    [preview.items]
  );
  const riskTotalBytes = useMemo(
    () => riskItems.reduce((sum, item) => sum + item.sizeBytes, 0),
    [riskItems]
  );

  const groupedByClient = useMemo(() => {
    const map = new Map<string, { clientName: string; totalBytes: number; items: CleanableItemDTO[] }>();
    for (const item of preview.items) {
      const existing = map.get(item.clientId) ?? {
        clientName: localizeClientName(item.clientId, item.clientName),
        totalBytes: 0,
        items: [],
      };
      existing.totalBytes += item.sizeBytes;
      existing.items.push(item);
      map.set(item.clientId, existing);
    }
    return Array.from(map.entries()).map(([clientId, value]) => ({ clientId, ...value }));
  }, [preview.items, localizeClientName]);

  const canConfirm = !isExecuting && preview.items.length > 0 && (!preview.hasNotRecommended || acknowledgedRisk);

  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={() => !isExecuting && onCancel()}
      data-testid="trash-confirm-modal"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="modal-panel motion-modal-panel" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div
            style={{
              width: 46,
              height: 46,
              borderRadius: '50%',
              background: 'color-mix(in srgb, var(--fill-risk) 16%, transparent)',
              border: '1px solid var(--danger-glow)',
              color: 'var(--text-risk)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {preview.hasNotRecommended ? <AlertTriangle size={20} /> : <Trash2 size={20} />}
          </div>

          <div>
            <h3 style={{ margin: '0 0 3px', fontSize: 17, fontWeight: 700 }}>
              {preview.hasNotRecommended ? t('trashModal.titleRisk', { trash }) : t('trashModal.title', { trash })}
            </h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {t('trashModal.plannedPrefix')} <strong className="mono-num">{preview.items.length}</strong>{' '}
              {t('trashModal.plannedSuffix', { count: preview.items.length })}{' '}
              <strong className="mono-num" style={{ color: RECOMMENDATION_TEXT.recommended }}>
                {formatBytes(preview.totalBytes)}
              </strong>
            </div>
          </div>
        </div>

        {staleError && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 10,
              background: 'var(--surface-selected-review)',
              border: '1px solid color-mix(in srgb, var(--fill-review) 40%, transparent)',
              color: 'var(--text-primary)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              fontSize: 12,
            }}
          >
            <span>{staleError}</span>
            <button type="button" className="btn-subtle-pill" onClick={onRefreshPreview}>
              {t('trashModal.refreshList')}
            </button>
          </div>
        )}

        {preview.hasNotRecommended ? (
          <div
            style={{
              padding: 12,
              borderRadius: 11,
              background: 'var(--surface-selected-risk)',
              border: '1px solid color-mix(in srgb, var(--fill-risk) 42%, transparent)',
              display: 'flex',
              gap: 9,
              alignItems: 'flex-start',
            }}
          >
            <ShieldAlert size={16} style={{ color: RECOMMENDATION_TEXT.notRecommended, flexShrink: 0, marginTop: 1 }} />
            <div style={{ fontSize: 12 }}>
              <div style={{ fontWeight: 700, color: RECOMMENDATION_TEXT.notRecommended, marginBottom: 3 }}>
                {t('trashModal.riskHeading', { count: riskItems.length, size: formatBytes(riskTotalBytes) })}
              </div>
              <div style={{ color: 'var(--text-secondary)' }}>
                {t('trashModal.riskBody', { restoreHint: trashRestoreHint(platform, locale) })}
              </div>
            </div>
          </div>
        ) : (
          <div
            style={{
              padding: 10,
              borderRadius: 10,
              background: 'var(--surface-selected-recommended)',
              border: '1px solid color-mix(in srgb, var(--fill-recommended) 28%, transparent)',
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              fontSize: 12,
              color: 'var(--text-secondary)',
            }}
          >
            <ShieldCheck size={15} style={{ color: RECOMMENDATION_TEXT.recommended, flexShrink: 0 }} />
            <span>{trashRestoreHint(platform, locale)}</span>
          </div>
        )}

        <div style={{ maxHeight: 280, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {groupedByClient.map((group) => (
            <div key={group.clientId} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                <strong>{group.clientName}</strong>
                <span className="mono-num" style={{ color: 'var(--text-secondary)' }}>
                  {t('common.itemsCount', { count: group.items.length })} · {formatBytes(group.totalBytes)}
                </span>
              </div>

              <div className="glass-card" style={{ borderRadius: 10, overflow: 'hidden' }}>
                {group.items.map((item, idx) => {
                  const isRisk = item.recommendation === 'notRecommended';
                  const localized = localizeItem(item);
                  return (
                    <div
                      key={item.id}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        padding: '8px 10px',
                        borderBottom: idx < group.items.length - 1 ? '1px solid var(--divider)' : 'none',
                        background: isRisk ? 'var(--surface-selected-risk)' : 'transparent',
                      }}
                    >
                      <span
                        style={{
                          color: isRisk ? RECOMMENDATION_TEXT.notRecommended : 'var(--text-secondary)',
                          marginTop: 2,
                          flexShrink: 0,
                        }}
                      >
                        {isRisk ? <ShieldAlert size={13} /> : item.isDirectory ? <Folder size={13} /> : <FileText size={13} />}
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span
                            style={{
                              fontWeight: isRisk ? 600 : 500,
                              color: isRisk ? RECOMMENDATION_TEXT.notRecommended : 'var(--text-primary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {localized.preferredTitle}
                          </span>
                          {isRisk && (
                            <span
                              className="badge-pill"
                              style={{
                                background: 'color-mix(in srgb, var(--fill-risk) 18%, transparent)',
                                color: RECOMMENDATION_TEXT.notRecommended,
                              }}
                            >
                              {recommendationDisplayName('notRecommended', locale)}
                            </span>
                          )}
                        </div>
                        {isRisk && (
                          <div style={{ fontSize: 11, color: RECOMMENDATION_TEXT.notRecommended, marginTop: 2 }}>
                            {localized.safetyNote}
                          </div>
                        )}
                        <div
                          className="mono-path"
                          style={{
                            fontSize: 11,
                            color: 'var(--text-secondary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {abbreviatePath(item.path, platform)}
                        </div>
                      </div>
                      <span className="mono-num" style={{ fontSize: 12, color: 'var(--text-secondary)', flexShrink: 0 }}>
                        {formatBytes(item.sizeBytes)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {preview.hasNotRecommended && (
          <button
            type="button"
            onClick={() => setAcknowledgedRisk((v) => !v)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              padding: '10px 12px',
              borderRadius: 10,
              border: `1px solid ${
                acknowledgedRisk ? 'color-mix(in srgb, var(--fill-risk) 55%, transparent)' : 'var(--border-rim)'
              }`,
              background: acknowledgedRisk ? 'var(--surface-selected-risk)' : 'var(--surface-muted)',
              color: 'var(--text-primary)',
              textAlign: 'left',
            }}
            data-testid="risk-ack-checkbox"
          >
            <span
              className={`check-btn ${acknowledgedRisk ? 'checked' : ''}`}
              style={{ '--check-color': RECOMMENDATION_FILL.notRecommended } as React.CSSProperties}
            >
              {acknowledgedRisk && <Check size={12} strokeWidth={3} />}
            </span>
            <span style={{ fontSize: 12.5, fontWeight: 500 }}>
              {t('trashModal.riskCheckbox', { trash })}
            </span>
          </button>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, paddingTop: 4 }}>
          <button type="button" className="btn-subtle-pill" disabled={isExecuting} onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn-glow-danger"
            disabled={!canConfirm}
            onClick={() => onConfirm(acknowledgedRisk)}
            data-testid="confirm-trash-execute-btn"
          >
            {isExecuting ? <Loader2 size={14} className="spin-icon" /> : <Trash2 size={14} />}
            <span>{isExecuting ? t('trashModal.executing', { trash }) : t('trashModal.confirm', { trash })}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
