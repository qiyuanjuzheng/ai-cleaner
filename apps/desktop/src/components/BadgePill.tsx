import type { CSSProperties, ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'recommended' | 'review' | 'risk' | 'link' | 'excluded';

export interface BadgePillProps {
  tone?: BadgeTone;
  /** 自定义主色：自动生成同色低透明度背景与同色文字，用于分类色等动态色。 */
  color?: string;
  /** `color` 模式下背景混色比例，默认 16%。 */
  tintPercent?: number;
  shrink?: boolean;
  mono?: boolean;
  className?: string;
  style?: CSSProperties;
  title?: string;
  testId?: string;
  children: ReactNode;
}

/**
 * 语义化的小徽标。统一 `.badge-pill` 的底色/文字色组合，
 * 避免每个视图重复写 `color-mix(in srgb, var(--fill-*) …)` 内联样式。
 */
export function BadgePill({
  tone = 'neutral',
  color,
  tintPercent = 16,
  shrink = false,
  mono = false,
  className,
  style,
  title,
  testId,
  children,
}: BadgePillProps) {
  const classes = [
    'badge-pill',
    color ? '' : `badge-tone-${tone}`,
    shrink ? 'badge-shrink' : '',
    mono ? 'mono-num' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      style={
        color
          ? {
              background: `color-mix(in srgb, ${color} ${tintPercent}%, transparent)`,
              color,
              ...style,
            }
          : style
      }
      title={title}
      data-testid={testId}
    >
      {children}
    </span>
  );
}
