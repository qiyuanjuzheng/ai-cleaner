import type { CSSProperties } from 'react';

interface AuroraBackdropProps {
  /** 当前激活的强调色，必须是令牌引用（例如 `var(--client-accent-cursor)`）。 */
  accent: string;
}

/**
 * 详情区背景的极光光斑层（需求 2.9、2.10）。
 *
 * 三个光斑的颜色取自 `--aurora-a/b/c`；第一个光斑大部分混入当前强调色，第二个少量混入，
 * 强调色通过 `--aurora-accent` 传入，切换客户端时光斑色调随之变化。漂移动画只改
 * `transform` 与 `opacity`，样式见 `styles/app.css` 的 `.aurora-*`。
 */
export function AuroraBackdrop({ accent }: AuroraBackdropProps) {
  return (
    <div
      className="aurora-backdrop"
      style={{ '--aurora-accent': accent } as CSSProperties}
      aria-hidden="true"
      data-testid="aurora-backdrop"
    >
      <span className="aurora-blob aurora-blob-a" />
      <span className="aurora-blob aurora-blob-b" />
      <span className="aurora-blob aurora-blob-c" />
    </div>
  );
}
