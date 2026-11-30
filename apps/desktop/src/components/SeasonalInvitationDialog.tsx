import { useEffect, useId, useRef } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { useI18n } from '../i18n';
import { KIROWEEN_THEME } from '../lib/themes';
import { KIRO_MARK_BODY_PATH, KIRO_MARK_EYES, KIRO_MARK_VIEWBOX_ATTR } from './decorations/ghost';
import type { PresenceInjectedProps } from './Presence';

interface SeasonalInvitationDialogProps extends PresenceInjectedProps {
  /** 选择试用；`origin` 为“试用 Kiroween”按钮中心，作为召唤过渡的起点（需求 7.5）。 */
  onAccept: (origin: { x: number; y: number }) => void;
  /** 关闭邀请（按钮、Esc 或点击遮罩），保持当前主题（需求 7.6）。 */
  onDismiss: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Kiroween 季节试用邀请（需求 7.11、7.14）。
 *
 * 模态对话框：打开时焦点落在“试用 Kiroween”，Tab 在对话框内循环，Esc 等同“关闭”，
 * 卸载时把焦点还给打开前的元素。插画为紫色圆角方块上的 Kiro 官方幽灵标志，
 * 颜色取自注册表中 Kiroween 的预览色，不随当前主题变化。
 */
export function SeasonalInvitationDialog({
  onAccept,
  onDismiss,
  'data-state': dataState,
  onAnimationEnd,
}: SeasonalInvitationDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const closing = dataState === 'closed';

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    acceptRef.current?.focus();
    return () => {
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!closing) onDismiss();
      return;
    }
    if (event.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    const inside = active instanceof Node && panel.contains(active);
    if (event.shiftKey && (active === first || !inside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !inside)) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleAccept = () => {
    if (closing) return;
    const rect = acceptRef.current?.getBoundingClientRect();
    const origin = rect
      ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    onAccept(origin);
  };

  const { accent, canvas } = KIROWEEN_THEME.preview;

  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={() => {
        if (!closing) onDismiss();
      }}
      onKeyDown={handleKeyDown}
      data-testid="seasonal-invitation-dialog"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div
        ref={panelRef}
        className="modal-panel motion-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        style={{ maxWidth: 400, alignItems: 'center', textAlign: 'center' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="seasonal-emblem-stage"
          aria-hidden="true"
          style={{ '--seasonal-accent': accent } as CSSProperties}
        >
          <span className="seasonal-emblem-aura" />
          <span className="seasonal-sparkle sp-a" />
          <span className="seasonal-sparkle sp-b" />
          <span className="seasonal-sparkle sp-c" />
          <div
            className="seasonal-emblem-tile"
            style={{
              background: `linear-gradient(150deg, color-mix(in srgb, ${accent} 78%, #fff), ${accent})`,
              boxShadow: `0 12px 28px color-mix(in srgb, ${accent} 40%, transparent)`,
            }}
          >
            <svg className="seasonal-ghost-svg" viewBox={KIRO_MARK_VIEWBOX_ATTR} width={40} height={48} focusable="false">
              <path d={KIRO_MARK_BODY_PATH} fill="#fff" />
              <g className="seasonal-ghost-eyes">
                {KIRO_MARK_EYES.map((d) => (
                  <path key={d} d={d} fill={canvas} />
                ))}
              </g>
            </svg>
          </div>
        </div>

        <h3 id={titleId} style={{ margin: 0, fontSize: 17, fontWeight: 700, color: 'var(--text-primary)' }}>
          {t('theme.invitation.title')}
        </h3>
        <p id={descId} style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--text-secondary)' }}>
          {t('theme.invitation.body')}
        </p>

        <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 4 }}>
          <button type="button" className="btn-subtle-pill" onClick={() => !closing && onDismiss()} data-testid="seasonal-invitation-dismiss">
            {t('theme.invitation.dismiss')}
          </button>
          <button
            ref={acceptRef}
            type="button"
            className="btn-glow-primary seasonal-accept-btn"
            onClick={handleAccept}
            data-testid="seasonal-invitation-accept"
          >
            {t('theme.invitation.try')}
          </button>
        </div>
      </div>
    </div>
  );
}
