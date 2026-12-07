import type { ReactNode } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  testId?: string;
}

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  /** 轨道角色：切换面板用 `tablist`，普通筛选组用 `group`。 */
  role?: 'tablist' | 'group';
  /** 设置后按钮带 `role` 与 `aria-selected`（用于标签页）。 */
  itemRole?: 'tab';
  /** 设置后按钮带 `aria-pressed`（用于筛选开关）。 */
  pressed?: boolean;
  /** 轨道类名，默认 `.segmented-track`。 */
  trackClassName?: string;
  /** 按钮类名，默认 `.segmented-btn`。 */
  buttonClassName?: string;
  disabled?: boolean;
}

/**
 * 分段选择控件。集中处理 active 高亮、可访问性角色与 testid 透传，
 * 避免每个视图重复写一遍 `.segmented-track` / `.segmented-btn` 的组合逻辑。
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  role = 'group',
  itemRole,
  pressed = false,
  trackClassName = 'segmented-track',
  buttonClassName = 'segmented-btn',
  disabled = false,
}: SegmentedControlProps<T>) {
  return (
    <div className={trackClassName} role={role} aria-label={ariaLabel}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            {...(itemRole ? { role: itemRole, 'aria-selected': active } : {})}
            {...(pressed ? { 'aria-pressed': active } : {})}
            className={`${buttonClassName} ${active ? 'active' : ''}`}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            data-testid={option.testId}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
