import type { CSSProperties, ReactNode } from 'react';
import { useI18n } from '../i18n';
import { ModalFrame } from './ModalFrame';
import type { PresenceInjectedProps } from './Presence';

export interface ConfirmDialogProps extends PresenceInjectedProps {
  title: ReactNode;
  /** 标题行图标，通常带自己的语义色。 */
  icon?: ReactNode;
  description?: ReactNode;
  /** 描述与操作按钮之间的自定义内容。 */
  children?: ReactNode;
  confirmLabel: ReactNode;
  cancelLabel?: ReactNode;
  /** 确认按钮样式，默认危险操作。 */
  tone?: 'danger' | 'primary';
  busy?: boolean;
  confirmDisabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  maxWidth?: number;
  backdropTestId?: string;
  panelTestId?: string;
  confirmTestId?: string;
  cancelTestId?: string;
  panelStyle?: CSSProperties;
  role?: 'dialog' | 'alertdialog';
  ariaModal?: boolean;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
}

/**
 * 通用确认弹窗：图标标题 + 描述 + 可选内容 + 取消/确认。
 * 用于风险确认、清空历史、移除插件、安装插件等「一问一答」场景。
 */
export function ConfirmDialog({
  title,
  icon,
  description,
  children,
  confirmLabel,
  cancelLabel,
  tone = 'danger',
  busy = false,
  confirmDisabled = false,
  onCancel,
  onConfirm,
  maxWidth,
  backdropTestId,
  panelTestId,
  confirmTestId,
  cancelTestId,
  panelStyle,
  role = 'dialog',
  ariaModal = true,
  ariaLabelledBy,
  ariaDescribedBy,
  'data-state': dataState,
  onAnimationEnd,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const confirmClass = tone === 'primary' ? 'btn-glow-primary' : 'btn-glow-danger';

  return (
    <ModalFrame
      onBackdropClick={busy ? undefined : onCancel}
      backdropTestId={backdropTestId}
      panelTestId={panelTestId}
      maxWidth={maxWidth}
      panelStyle={panelStyle}
      role={role}
      ariaModal={ariaModal}
      ariaLabelledBy={ariaLabelledBy}
      ariaDescribedBy={ariaDescribedBy}
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        {icon}
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{title}</h3>
      </div>

      {description !== undefined && description !== null && (
        <div style={{ fontSize: 13, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
          {description}
        </div>
      )}

      {children}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button
          type="button"
          className="btn-subtle-pill"
          onClick={onCancel}
          disabled={busy}
          data-testid={cancelTestId}
        >
          {cancelLabel ?? t('common.cancel')}
        </button>
        <button
          type="button"
          className={confirmClass}
          onClick={onConfirm}
          disabled={busy || confirmDisabled}
          data-testid={confirmTestId}
        >
          {confirmLabel}
        </button>
      </div>
    </ModalFrame>
  );
}
