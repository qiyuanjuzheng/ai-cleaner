import { ShieldAlert } from 'lucide-react';
import { useI18n } from '../i18n';
import { formatBytes, trashName } from '../lib/format';
import { RECOMMENDATION_TEXT } from '../lib/theme';
import type { CleanableItemDTO, PlatformKind } from '../rpc/types';
import type { PresenceInjectedProps } from './Presence';

interface RiskConfirmDialogProps extends PresenceInjectedProps {
  item: CleanableItemDTO;
  platform: PlatformKind;
  onCancel: () => void;
  onConfirm: () => void;
}

export function RiskConfirmDialog({
  item,
  platform,
  onCancel,
  onConfirm,
  'data-state': dataState,
  onAnimationEnd,
}: RiskConfirmDialogProps) {
  const { locale, t, localizeItem } = useI18n();
  const localized = localizeItem(item);

  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={onCancel}
      data-testid="risk-confirm-dialog"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="modal-panel motion-modal-panel" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ShieldAlert size={22} style={{ color: RECOMMENDATION_TEXT.notRecommended }} />
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{t('riskModal.title')}</h3>
        </div>

        <div style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
          <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
            {localized.clientName} · {localized.preferredTitle} ({formatBytes(item.sizeBytes)})
          </div>
          <p style={{ margin: '0 0 8px' }}>{localized.safetyNote}</p>
          <p style={{ margin: 0, fontSize: 12 }}>{t('riskModal.hint', { trash: trashName(platform, locale) })}</p>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn-subtle-pill" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn-glow-danger"
            onClick={onConfirm}
            data-testid="confirm-risk-select-btn"
          >
            {t('riskModal.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
