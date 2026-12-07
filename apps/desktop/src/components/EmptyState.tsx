import type { CSSProperties, ReactNode } from 'react';

type EmptyStateTitleTag = 'h2' | 'h3' | 'strong' | 'div' | 'p';

export interface EmptyStateProps {
  /** 根节点类名，默认 App 通用的 `hero-center-stage`。 */
  className?: string;
  icon?: ReactNode;
  title?: ReactNode;
  description?: ReactNode;
  /** 操作按钮区，按传入节点原样渲染。 */
  actions?: ReactNode;
  /** 标题标签，默认 `h3`。 */
  titleAs?: EmptyStateTitleTag;
  titleClassName?: string;
  titleStyle?: CSSProperties;
  descriptionClassName?: string;
  descriptionStyle?: CSSProperties;
  testId?: string;
  role?: string;
}

/**
 * 统一的空状态 / 加载中 / 无匹配占位。
 * 各视图只需要传图标、标题、说明和操作，不再重复 `hero-center-stage` 之类的外壳结构。
 */
export function EmptyState({
  className = 'hero-center-stage',
  icon,
  title,
  description,
  actions,
  titleAs: Title = 'h3',
  titleClassName,
  titleStyle = { margin: 0 },
  descriptionClassName,
  descriptionStyle,
  testId,
  role,
}: EmptyStateProps) {
  return (
    <div className={className} data-testid={testId} role={role}>
      {icon}
      {title !== undefined && title !== null && (
        <Title className={titleClassName} style={titleStyle}>
          {title}
        </Title>
      )}
      {description !== undefined && description !== null && (
        <p className={descriptionClassName} style={{ margin: 0, ...descriptionStyle }}>
          {description}
        </p>
      )}
      {actions}
    </div>
  );
}
