import type { ResolvedTheme } from './themeState';

/**
 * 把解析后的主题写到根元素（需求 1.3）。
 *
 * 在同一次同步调用内依次写入 `data-theme-key`（选择 `styles/tokens.css` 的令牌块）与
 * `data-theme`（`color-scheme` 与 Logo 变体），两者之间没有 `await`，浏览器不会渲染出
 * 两个属性不一致的帧。
 */
export function applyThemeToRoot(resolved: ResolvedTheme, root: HTMLElement = document.documentElement): void {
  root.dataset.themeKey = resolved.key;
  root.dataset.theme = resolved.scheme;
}
