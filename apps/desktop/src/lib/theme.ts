import type { CleanupRecommendation, ScanCategory } from '../rpc/types';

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

/** 每个键在 `styles/tokens.css` 中都有对应的 `--client-accent-<key>` 令牌。 */
export const ACCENT_TOKENS: ReadonlySet<string> = new Set([
  'claude',
  'claudeDesktop',
  'cursor',
  'codex',
  'chatgpt',
  'workbuddy',
  'doubao',
  'workdaddy',
  'deepseek',
  'trae',
  'qoder',
  'lingma',
  'kiro',
  'zcode',
  'windsurf',
  'opencode',
  'pi',
  'gemini',
  'multica',
  'copilot',
  'cherry',
  'anythingllm',
  't3',
  'stepfun',
  'kimi',
  'yuanbao',
  'ollama',
  'lmstudio',
  'chatbox',
  'jan',
  'zed',
  'tempAI',
  'tempUnattributed',
  'custom',
]);

export function accentColorForToken(token: string): string {
  const key = ACCENT_TOKENS.has(token) ? token : 'custom';
  return `var(--client-accent-${key})`;
}

export function clientAccentById(clientId: string): string {
  if (clientId.startsWith('custom-')) return accentColorForToken('custom');
  if (clientId === 'other-ai-temp') return accentColorForToken('tempAI');
  if (clientId === 'system-tmp-unattributed') return accentColorForToken('tempUnattributed');
  const map: Record<string, string> = {
    'claude-code': 'claude',
    'claude-desktop': 'claudeDesktop',
    'chatgpt-desktop': 'chatgpt',
    'gemini-antigravity': 'gemini',
    'cherry-studio': 'cherry',
    't3-code': 't3',
    'lm-studio': 'lmstudio',
  };
  return accentColorForToken(map[clientId] ?? clientId);
}

type LogoSpec = { kind: 'single'; name: string } | { kind: 'themed'; name: string };

const CLIENT_LOGOS: Record<string, LogoSpec> = {
  'claude-code': { kind: 'single', name: 'claude-code' },
  codex: { kind: 'single', name: 'codex' },
  workbuddy: { kind: 'single', name: 'workbuddy' },
  doubao: { kind: 'single', name: 'doubao' },
  cursor: { kind: 'themed', name: 'cursor' },
  deepseek: { kind: 'single', name: 'deepseek' },
  trae: { kind: 'single', name: 'trae' },
  qoder: { kind: 'single', name: 'qoder' },
  lingma: { kind: 'single', name: 'lingma' },
  kiro: { kind: 'single', name: 'kiro' },
  zcode: { kind: 'single', name: 'zcode' },
  windsurf: { kind: 'themed', name: 'windsurf' },
  'claude-desktop': { kind: 'single', name: 'claude-desktop' },
  'chatgpt-desktop': { kind: 'themed', name: 'chatgpt-desktop' },
  opencode: { kind: 'themed', name: 'opencode' },
  pi: { kind: 'themed', name: 'pi' },
  'gemini-antigravity': { kind: 'single', name: 'gemini-antigravity' },
  multica: { kind: 'themed', name: 'multica' },
  copilot: { kind: 'themed', name: 'copilot' },
  'cherry-studio': { kind: 'single', name: 'cherry-studio' },
  anythingllm: { kind: 'single', name: 'anythingllm' },
  't3-code': { kind: 'single', name: 't3-code' },
  stepfun: { kind: 'single', name: 'stepfun' },
  kimi: { kind: 'themed', name: 'kimi' },
  yuanbao: { kind: 'single', name: 'yuanbao' },
  ollama: { kind: 'themed', name: 'ollama' },
  'lm-studio': { kind: 'single', name: 'lm-studio' },
  chatbox: { kind: 'single', name: 'chatbox' },
  jan: { kind: 'single', name: 'jan' },
  zed: { kind: 'themed', name: 'zed' },
};

export function resolveClientLogoSrc(clientId: string, effectiveTheme: 'light' | 'dark'): string | null {
  const spec = CLIENT_LOGOS[clientId];
  if (!spec) return null;
  const filename = spec.kind === 'themed' ? `${spec.name}-${effectiveTheme}` : spec.name;
  return `/client-logos/${filename}.png`;
}
