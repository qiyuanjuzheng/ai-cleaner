import { Search, X } from 'lucide-react';
import type { CSSProperties } from 'react';

export interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** 默认取 `placeholder`，读屏时与占位提示一致。 */
  ariaLabel?: string;
  /** 清除按钮的无障碍标签。 */
  clearLabel?: string;
  testId?: string;
  /** 容器类名，默认为 App 通用的 `.search-box`。 */
  containerClassName?: string;
  /** 输入框类型，默认 `text`。 */
  inputType?: 'text' | 'search';
  inputClassName?: string;
  iconClassName?: string;
  /**
   * 搜索图标的内联样式。默认跟随 `.search-box` 的灰色小图标；
   * 传 `null` 可关闭内联样式（图标由 CSS 定位时使用）。
   */
  iconStyle?: CSSProperties | null;
  /** 清除按钮类名；传入后按钮改用该类名，不再使用内联样式。 */
  clearButtonClassName?: string;
  /** 是否在有内容时显示清除按钮，默认 `true`。 */
  clearable?: boolean;
  /** 容器标签，默认 `div`。 */
  as?: 'div' | 'label';
}

const DEFAULT_ICON_STYLE: CSSProperties = { color: 'var(--text-tertiary)', flexShrink: 0 };
const DEFAULT_CLEAR_STYLE: CSSProperties = {
  border: 'none',
  background: 'transparent',
  padding: 0,
  color: 'var(--text-tertiary)',
};

/**
 * 统一的搜索输入框：搜索图标 + 输入框 + 清除按钮。
 * 各视图仅通过类名 / testid 适配自己的布局，不再重复这套结构。
 */
export function SearchField({
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearLabel,
  testId,
  containerClassName = 'search-box',
  inputType = 'text',
  inputClassName,
  iconClassName,
  iconStyle,
  clearButtonClassName,
  clearable = true,
  as: Container = 'div',
}: SearchFieldProps) {
  return (
    <Container className={containerClassName}>
      <Search
        size={13}
        className={iconClassName}
        style={iconStyle === null ? undefined : (iconStyle ?? DEFAULT_ICON_STYLE)}
        aria-hidden="true"
      />
      <input
        type={inputType}
        className={inputClassName}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        data-testid={testId}
      />
      {clearable && value && (
        <button
          type="button"
          className={clearButtonClassName}
          style={clearButtonClassName ? undefined : DEFAULT_CLEAR_STYLE}
          onClick={() => onChange('')}
          aria-label={clearLabel ?? placeholder}
        >
          <X size={13} />
        </button>
      )}
    </Container>
  );
}
