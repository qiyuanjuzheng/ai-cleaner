import type { CleanupRecommendation, ScanCategory } from '../rpc/types';
import { ACCENT_TOKENS, CLIENT_ACCENT_TOKEN_BY_ID, CLIENT_LOGOS } from './client-branding.generated';

export { ACCENT_TOKENS };

/**
 * JS/SVG 颜色映射。所有值都是 `var(--token)` 字符串，令牌定义在 `styles/tokens.css`，
 * 切换主题时随根元素令牌自动更新，无需重新渲染组件。
 * `*_FILL` 用于圆点、进度条、图表描边、复选框底色等非文本填充；`*_TEXT` 用于文字与图标。
 */

export const EXCLUDED_ACCENT_FILL = 'var(--fill-excluded)';
export const EXCLUDED_ACCENT_TEXT = 'var(--text-excluded)';

export const RECOMMENDATION_FILL: Record<CleanupRecommendation, string> = {
  recommended: 'var(--fill-recommended)',
  reviewSuggested: 'var(--fill-review)',
  notRecommended: 'var(--fill-risk)',
};

export const RECOMMENDATION_TEXT: Record<CleanupRecommendation, string> = {
  recommended: 'var(--text-recommended)',
  reviewSuggested: 'var(--text-review)',
  notRecommended: 'var(--text-risk)',
};

/** 分类色在各主题下均满足文本对比度，可同时用作文字色与填充底色。 */
export const CATEGORY_COLORS: Record<ScanCategory, string> = {
  sessions: 'var(--cat-sessions)',
  cache: 'var(--cat-cache)',
  temporary: 'var(--cat-temporary)',
  logs: 'var(--cat-logs)',
  custom: 'var(--cat-custom)',
  protectedData: 'var(--cat-protectedData)',
};

export function accentColorForToken(token: string): string {
  const key = ACCENT_TOKENS.has(token) ? token : 'custom';
  return `var(--client-accent-${key})`;
}

export function clientAccentById(clientId: string): string {
  if (clientId.startsWith('custom-')) return accentColorForToken('custom');
  if (clientId === 'other-ai-temp') return accentColorForToken('tempAI');
  if (clientId === 'system-tmp-unattributed') return accentColorForToken('tempUnattributed');
  return accentColorForToken(CLIENT_ACCENT_TOKEN_BY_ID[clientId] ?? clientId);
}

export function resolveClientLogoSrc(clientId: string, effectiveTheme: 'light' | 'dark'): string | null {
  const spec = CLIENT_LOGOS[clientId];
  if (!spec) return null;
  const filename = spec.kind === 'themed' ? `${spec.name}-${effectiveTheme}` : spec.name;
  return `/client-logos/${filename}.png`;
}
