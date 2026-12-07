import type { CSSProperties, KeyboardEventHandler, ReactNode, Ref } from 'react';
import type { PresenceInjectedProps } from './Presence';

export interface ModalFrameProps extends PresenceInjectedProps {
  children: ReactNode;
  /** 点击遮罩时调用；省略表示点击遮罩不关闭。 */
  onBackdropClick?: () => void;
  backdropTestId?: string;
  panelTestId?: string;
  /** 面板最大宽度（px），写入 `.modal-panel` 的 maxWidth。 */
  maxWidth?: number;
  panelStyle?: CSSProperties;
  panelClassName?: string;
  backdropClassName?: string;
  role?: 'dialog' | 'alertdialog';
  ariaModal?: boolean;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  panelRef?: Ref<HTMLDivElement>;
  onBackdropKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  onPanelKeyDown?: KeyboardEventHandler<HTMLDivElement>;
}

/**
 * 统一模态框外壳：遮罩 + 面板，并透传 Presence 的 `data-state` / `onAnimationEnd`。
 * 各弹窗只负责内容，不再重复 `.modal-backdrop` / `.modal-panel` 与点击冒泡处理。
 */
export function ModalFrame({
  children,
  onBackdropClick,
  backdropTestId,
  panelTestId,
  maxWidth,
  panelStyle,
  panelClassName,
  backdropClassName,
  role,
  ariaModal,
  ariaLabelledBy,
  ariaDescribedBy,
  panelRef,
  onBackdropKeyDown,
  onPanelKeyDown,
  'data-state': dataState,
  onAnimationEnd,
}: ModalFrameProps) {
  const backdropClasses = ['modal-backdrop', 'motion-modal-backdrop', backdropClassName]
    .filter(Boolean)
    .join(' ');
  const panelClasses = ['modal-panel', 'motion-modal-panel', panelClassName]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={backdropClasses}
      onClick={onBackdropClick}
      data-testid={backdropTestId}
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
      onKeyDown={onBackdropKeyDown}
    >
      <div
        ref={panelRef}
        className={panelClasses}
        style={maxWidth ? { maxWidth, ...panelStyle } : panelStyle}
        onClick={(e) => e.stopPropagation()}
        role={role}
        aria-modal={ariaModal}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        data-testid={panelTestId}
        onKeyDown={onPanelKeyDown}
      >
        {children}
      </div>
    </div>
  );
}
