import type { CleanupRecommendation, InstalledPluginDTO, ScanCategory } from '../rpc/types';
import { ACCENT_TOKENS, CLIENT_ACCENT_TOKEN_BY_ID, CLIENT_LOGOS } from './client-branding.generated';

export { ACCENT_TOKENS };

const PLUGIN_ACCENT_HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const PLUGIN_PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

export interface PluginLogoSet {
  readonly logoDataUrl?: string;
  readonly logoLightDataUrl?: string;
  readonly logoDarkDataUrl?: string;
}

interface PluginBrandingEntry extends PluginLogoSet {
  readonly accentColor?: string;
}

let pluginBrandingById = new Map<string, PluginBrandingEntry>();

function sanitizeHexAccent(value: string | undefined): string | undefined {
  return typeof value === 'string' && PLUGIN_ACCENT_HEX_RE.test(value) ? value : undefined;
}

function sanitizePngDataUrl(value: string | undefined): string | undefined {
  return typeof value === 'string' && PLUGIN_PNG_DATA_URL_RE.test(value) ? value : undefined;
}

export function sanitizePluginAccentColor(value: string | undefined): string | undefined {
  return sanitizeHexAccent(value);
}

export function sanitizePluginLogoDataUrl(value: string | undefined): string | undefined {
  return sanitizePngDataUrl(value);
}

export function resolveThemedPluginLogoSrc(
  logos: PluginLogoSet | undefined,
  effectiveTheme: 'light' | 'dark'
): string | null {
  if (!logos) return null;
  const light = sanitizePngDataUrl(logos.logoLightDataUrl);
  const dark = sanitizePngDataUrl(logos.logoDarkDataUrl);
  const fallback = sanitizePngDataUrl(logos.logoDataUrl);
  if (effectiveTheme === 'dark') {
    return dark ?? fallback ?? light ?? null;
  }
  return light ?? fallback ?? dark ?? null;
}

export function setPluginBrandingCatalog(plugins: readonly InstalledPluginDTO[]): void {
  const next = new Map<string, PluginBrandingEntry>();
  for (const plugin of plugins) {
    if (plugin.kind !== 'client') continue;
    const accentColor = sanitizeHexAccent(plugin.accentColor);
    const logoDataUrl = sanitizePngDataUrl(plugin.logoDataUrl);
    const logoLightDataUrl = sanitizePngDataUrl(plugin.logoLightDataUrl);
    const logoDarkDataUrl = sanitizePngDataUrl(plugin.logoDarkDataUrl);
    if (accentColor || logoDataUrl || logoLightDataUrl || logoDarkDataUrl) {
      next.set(plugin.id, {
        accentColor,
        logoDataUrl,
        logoLightDataUrl,
        logoDarkDataUrl,
      });
    }
  }
  pluginBrandingById = next;
}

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

export function clientAccentById(clientId: string, fallbackAccentColor?: string): string {
  if (clientId.startsWith('custom-')) return accentColorForToken('custom');
  if (clientId === 'other-ai-temp') return accentColorForToken('tempAI');
  if (clientId === 'system-tmp-unattributed') return accentColorForToken('tempUnattributed');
  if (Object.prototype.hasOwnProperty.call(CLIENT_ACCENT_TOKEN_BY_ID, clientId)) {
    return accentColorForToken(CLIENT_ACCENT_TOKEN_BY_ID[clientId]);
  }
  const pluginAccent = pluginBrandingById.get(clientId)?.accentColor;
  if (pluginAccent) return pluginAccent;
  const fallbackAccent = sanitizeHexAccent(fallbackAccentColor);
  if (fallbackAccent) return fallbackAccent;
  return accentColorForToken(clientId);
}

export function resolveClientLogoSrc(clientId: string, effectiveTheme: 'light' | 'dark'): string | null {
  if (Object.prototype.hasOwnProperty.call(CLIENT_LOGOS, clientId)) {
    const spec = CLIENT_LOGOS[clientId];
    const filename = spec.kind === 'themed' ? `${spec.name}-${effectiveTheme}` : spec.name;
    return `/client-logos/${filename}.png`;
  }
  const pluginBranding = pluginBrandingById.get(clientId);
  if (!pluginBranding) return null;
  if (effectiveTheme === 'dark') {
    return (
      pluginBranding.logoDarkDataUrl ??
      pluginBranding.logoDataUrl ??
      pluginBranding.logoLightDataUrl ??
      null
    );
  }
  return (
    pluginBranding.logoLightDataUrl ??
    pluginBranding.logoDataUrl ??
    pluginBranding.logoDarkDataUrl ??
    null
  );
}
