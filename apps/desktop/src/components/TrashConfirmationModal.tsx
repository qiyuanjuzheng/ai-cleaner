import { AlertTriangle, Check, FileText, Folder, Loader2, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { abbreviatePath, formatBytes, recommendationDisplayName, trashName, trashRestoreHint } from '../lib/format';
import {
  isPureSafePreview,
  safeBucketDescriptionKey,
  safeBucketTitleKey,
  summarizePreviewByCategory,
} from '../lib/safeBuckets';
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
  const [showDetails, setShowDetails] = useState(false);

  useEffect(() => {
    setAcknowledgedRisk(false);
    setShowDetails(false);
  }, [preview.confirmationToken]);

  const trash = trashName(platform, locale);
  const isPureSafe = isPureSafePreview(preview);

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

  const safeCategorySummaries = useMemo(
    () => (isPureSafe ? summarizePreviewByCategory(preview.items) : []),
    [isPureSafe, preview.items]
  );

  const clientsSummary = useMemo(() => {
    const sortedNames = [...groupedByClient]
      .sort((a, b) => b.totalBytes - a.totalBytes)
      .map((group) => group.clientName);
    const separator = locale === 'zh-CN' ? '、' : ', ';
    if (sortedNames.length <= 3) {
      return sortedNames.join(separator);
    }
    const head = sortedNames.slice(0, 3).join(separator);
    const more = t('safeClean.bucket.clientsMore', { count: sortedNames.length - 3 });
    return `${head}${locale === 'zh-CN' ? ' ' : ', '}${more}`;
  }, [groupedByClient, locale, t]);

  const canConfirm = !isExecuting && preview.items.length > 0 && (!preview.hasNotRecommended || acknowledgedRisk);
  const showGroupedDetails = !isPureSafe || showDetails;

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
          {isPureSafe ? (
            <div
              style={{
                width: 46,
                height: 46,
                borderRadius: '50%',
                background: 'var(--surface-selected-recommended)',
                border: '1px solid color-mix(in srgb, var(--fill-recommended) 32%, transparent)',
                color: RECOMMENDATION_TEXT.recommended,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <ShieldCheck size={22} />
            </div>
          ) : (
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
          )}

          <div>
            <h3 style={{ margin: '0 0 3px', fontSize: 17, fontWeight: 700 }}>
              {isPureSafe
                ? t('trashModal.safeTitle')
                : preview.hasNotRecommended
                  ? t('trashModal.titleRisk', { trash })
                  : t('trashModal.title', { trash })}
            </h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {isPureSafe ? (
                t('trashModal.safeSubtitle', {
                  size: formatBytes(preview.totalBytes),
                  count: preview.items.length,
                  trash,
                })
              ) : (
                <>
                  {t('trashModal.plannedPrefix')} <strong className="mono-num">{preview.items.length}</strong>{' '}
                  {t('trashModal.plannedSuffix', { count: preview.items.length })}{' '}
                  <strong className="mono-num" style={{ color: RECOMMENDATION_TEXT.recommended }}>
                    {formatBytes(preview.totalBytes)}
                  </strong>
                </>
              )}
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

        {isPureSafe ? (
          <>
            <div
              className="glass-card"
              style={{
                borderRadius: 12,
                padding: '10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              {safeCategorySummaries.map((bucket, idx) => (
                <div
                  key={bucket.category}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: 12,
                    paddingBottom: idx < safeCategorySummaries.length - 1 ? 8 : 0,
                    borderBottom: idx < safeCategorySummaries.length - 1 ? '1px solid var(--divider)' : 'none',
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
                      {t(safeBucketTitleKey(bucket.category))}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.4 }}>
                      {t(safeBucketDescriptionKey(bucket.category))}
                    </div>
                  </div>
                  <div
                    className="mono-num"
                    style={{
                      fontSize: 12,
                      color: 'var(--text-secondary)',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                      textAlign: 'right',
                    }}
                  >
                    <span>{t('common.itemsCount', { count: bucket.itemCount })}</span>
                    {' · '}
                    <strong style={{ color: 'var(--text-primary)' }}>{formatBytes(bucket.totalBytes)}</strong>
                  </div>
                </div>
              ))}

              <div
                style={{
                  paddingTop: 8,
                  borderTop: '1px solid var(--divider)',
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                }}
              >
                {t('trashModal.safeClientsLabel', { clients: clientsSummary })}
              </div>
            </div>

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
              <span>{t('trashModal.safePromise', { trash })}</span>
            </div>

            <div>
              <button
                type="button"
                className="btn-subtle-pill"
                aria-expanded={showDetails}
                onClick={() => setShowDetails((v) => !v)}
                data-testid="trash-modal-toggle-details"
              >
                {showDetails
                  ? t('trashModal.toggleDetailsHide')
                  : t('trashModal.toggleDetailsShow', { count: preview.items.length })}
              </button>
            </div>
          </>
        ) : preview.hasNotRecommended ? (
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

        {showGroupedDetails && (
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
        )}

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
            className={isPureSafe ? 'btn-glow-primary' : 'btn-glow-danger'}
            disabled={!canConfirm}
            onClick={() => onConfirm(acknowledgedRisk)}
            data-testid="confirm-trash-execute-btn"
          >
            {isExecuting ? <Loader2 size={14} className="spin-icon" /> : <Trash2 size={14} />}
            <span>
              {isExecuting
                ? t('trashModal.executing', { trash })
                : isPureSafe
                  ? t('trashModal.safeConfirm', { trash })
                  : t('trashModal.confirm', { trash })}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
