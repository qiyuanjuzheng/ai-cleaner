import { ShieldAlert } from 'lucide-react';
import { useI18n } from '../i18n';
import { formatBytes, trashName } from '../lib/format';
import { RECOMMENDATION_TEXT } from '../lib/theme';
import type { CleanableItemDTO, PlatformKind } from '../rpc/types';
import { ConfirmDialog } from './ConfirmDialog';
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
    <ConfirmDialog
      backdropTestId="risk-confirm-dialog"
      maxWidth={440}
      title={t('riskModal.title')}
      icon={<ShieldAlert size={22} style={{ color: RECOMMENDATION_TEXT.notRecommended }} />}
      description={
        <>
          <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
            {localized.clientName} · {localized.preferredTitle} ({formatBytes(item.sizeBytes)})
          </div>
          <p style={{ margin: '0 0 8px' }}>{localized.safetyNote}</p>
          <p style={{ margin: 0, fontSize: 12 }}>
            {t('riskModal.hint', { trash: trashName(platform, locale) })}
          </p>
        </>
      }
      confirmLabel={t('riskModal.confirm')}
      confirmTestId="confirm-risk-select-btn"
      onCancel={onCancel}
      onConfirm={onConfirm}
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    />
  );
}
