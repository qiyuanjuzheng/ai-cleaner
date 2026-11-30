import { Copy, FolderOpen, X } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  categoryDisplayName,
  formatBytes,
  formatDateTime,
  recommendationDisplayName,
  revealActionTitle,
} from '../lib/format';
import type { CleanableItemDTO, PlatformKind } from '../rpc/types';
import type { PresenceInjectedProps } from './Presence';

interface FullTitleModalProps extends PresenceInjectedProps {
  item: CleanableItemDTO;
  platform: PlatformKind;
  onClose: () => void;
  onCopyText: (text: string) => void;
  onReveal: (item: CleanableItemDTO) => void;
}

export function FullTitleModal({
  item,
  platform,
  onClose,
  onCopyText,
  onReveal,
  'data-state': dataState,
  onAnimationEnd,
}: FullTitleModalProps) {
  const { locale, t, localizeItem } = useI18n();
  const localized = localizeItem(item);
  const fullTitle = item.sessionTitle || localized.preferredTitle;

  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={onClose}
      data-testid="full-title-modal"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="modal-panel motion-modal-panel" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{t('fullTitleModal.title')}</h3>
          <button type="button" className="row-action-btn" onClick={onClose} aria-label={t('common.close')}>
            <X size={15} />
          </button>
        </div>

        <div
          className="glass-card"
          style={{
            padding: '12px 14px',
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: 0,
              userSelect: 'text',
              fontSize: 13.5,
              fontWeight: 600,
              lineHeight: 1.55,
              wordBreak: 'break-word',
            }}
            data-testid="full-title-content"
          >
            {fullTitle}
          </div>
          <button
            type="button"
            className="row-action-btn"
            style={{ flexShrink: 0 }}
            title={t('fullTitleModal.copyTitle')}
            aria-label={t('fullTitleModal.copyTitle')}
            onClick={() => onCopyText(fullTitle)}
          >
            <Copy size={13} />
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '8px 14px', fontSize: 12.5 }}>
          <span style={{ color: 'var(--text-secondary)' }}>{t('fullTitleModal.client')}</span>
          <span>{localized.clientName}</span>

          {item.sessionProjectName && (
            <>
              <span style={{ color: 'var(--text-secondary)' }}>{t('fullTitleModal.project')}</span>
              <span>{item.sessionProjectName}</span>
            </>
          )}

          <span style={{ color: 'var(--text-secondary)' }}>{t('fullTitleModal.categoryRec')}</span>
          <span>
            {categoryDisplayName(item.category, locale)} · {recommendationDisplayName(item.recommendation, locale)}
          </span>

          <span style={{ color: 'var(--text-secondary)' }}>{t('fullTitleModal.sizeModified')}</span>
          <span className="mono-num">
            {formatBytes(item.sizeBytes)} · {formatDateTime(item.modifiedAt, locale)}
          </span>

          <span style={{ color: 'var(--text-secondary)' }}>{t('fullTitleModal.note')}</span>
          <span style={{ userSelect: 'text' }}>{localized.hardProtectionReason || localized.safetyNote}</span>

          <span style={{ color: 'var(--text-secondary)' }}>{t('fullTitleModal.path')}</span>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
            <span className="mono-path" style={{ flex: 1, fontSize: 11.5, wordBreak: 'break-all', userSelect: 'text' }}>
              {item.path}
            </span>
            <button
              type="button"
              className="row-action-btn"
              style={{ flexShrink: 0 }}
              title={t('fullTitleModal.copyPath')}
              aria-label={t('fullTitleModal.copyPath')}
              onClick={() => onCopyText(item.path)}
            >
              <Copy size={13} />
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 4 }}>
          <button type="button" className="btn-subtle-pill" onClick={() => onReveal(item)}>
            <FolderOpen size={13} />
            <span>{revealActionTitle(platform, locale)}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
