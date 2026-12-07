import { Check, Lock, Minus } from 'lucide-react';
import type { ButtonHTMLAttributes, CSSProperties } from 'react';

type CheckIconKind = 'check' | 'minus' | 'lock';

export interface CheckControlProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'children'> {
  checked?: boolean;
  indeterminate?: boolean;
  /** 受保护项：附加 `.locked`，默认渲染为不可聚焦的 span。 */
  locked?: boolean;
  /** 锁定项胶囊的 title。 */
  lockedTitle?: string;
  /** 勾选底色，写入 `--check-color`。 */
  color?: string;
  /** 强制指定图标（例如受保护项在工作树列表里仍用按钮呈现 Lock）。 */
  icon?: CheckIconKind;
  /** 渲染成按钮还是仅展示的 span；锁定态默认 span。 */
  as?: 'button' | 'span';
  iconSize?: number;
  lockedIconSize?: number;
  testId?: string;
}

/**
 * 带锁定态的自定义勾选控件。
 * 统一 `.check-btn` 的 class 组合、`--check-color` 与 Check/Minus/Lock 图标，
 * 供条目列表、项目组、项目会话、工作树与确认弹窗共享。
 */
export function CheckControl({
  checked = false,
  indeterminate = false,
  locked = false,
  lockedTitle,
  color,
  icon,
  as,
  iconSize = 12,
  lockedIconSize = 11,
  testId,
  className,
  style,
  title,
  ...buttonProps
}: CheckControlProps) {
  const resolvedIcon: CheckIconKind | null =
    icon ?? (locked ? 'lock' : indeterminate ? 'minus' : checked ? 'check' : null);
  const classes = ['check-btn', locked ? 'locked' : '', checked ? 'checked' : '', className]
    .filter(Boolean)
    .join(' ');
  const mergedStyle = color
    ? ({ ...style, '--check-color': color } as CSSProperties)
    : style;

  const glyph =
    resolvedIcon === 'lock' ? (
      <Lock size={lockedIconSize} />
    ) : resolvedIcon === 'minus' ? (
      <Minus size={iconSize} strokeWidth={3} />
    ) : resolvedIcon === 'check' ? (
      <Check size={iconSize} strokeWidth={3} />
    ) : null;

  const renderAsSpan = as === 'span' || (locked && as !== 'button');

  if (renderAsSpan) {
    return (
      <span
        className={classes}
        style={mergedStyle}
        title={lockedTitle ?? title}
        aria-label={buttonProps['aria-label']}
        role={buttonProps.role}
        aria-checked={buttonProps['aria-checked']}
        aria-pressed={buttonProps['aria-pressed']}
        data-testid={testId}
      >
        {glyph}
      </span>
    );
  }

  return (
    <button
      {...buttonProps}
      type="button"
      className={classes}
      style={mergedStyle}
      title={title}
      data-testid={testId}
    >
      {glyph}
    </button>
  );
}
