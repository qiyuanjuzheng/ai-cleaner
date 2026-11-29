import type { CleanupRecommendation, ScanCategory } from '../rpc/types';
import { ACCENT_TOKEN_COLORS, CLIENT_ACCENT_TOKEN_BY_ID, CLIENT_LOGOS } from './client-branding.generated';

export const EXCLUDED_ACCENT_COLOR = '#8f80f5';

export const RECOMMENDATION_COLORS: Record<CleanupRecommendation, string> = {
  recommended: '#29d18a',
  reviewSuggested: '#faa838',
  notRecommended: '#e06b7a',
};

export const CATEGORY_COLORS: Record<ScanCategory, string> = {
  sessions: '#8580fa',
  cache: '#42adff',
  temporary: '#faa33d',
  logs: '#bd80f5',
  custom: '#2ec7bd',
  protectedData: '#d67080',
};

export function accentColorForToken(token: string): string {
  return ACCENT_TOKEN_COLORS[token] ?? '#29cc9e';
}

export function clientAccentById(clientId: string): string {
  if (clientId.startsWith('custom-')) return ACCENT_TOKEN_COLORS.custom;
  if (clientId === 'other-ai-temp') return ACCENT_TOKEN_COLORS.tempAI;
  if (clientId === 'system-tmp-unattributed') return ACCENT_TOKEN_COLORS.tempUnattributed;
  return accentColorForToken(CLIENT_ACCENT_TOKEN_BY_ID[clientId] ?? clientId);
}

export function resolveClientLogoSrc(clientId: string, effectiveTheme: 'light' | 'dark'): string | null {
  const spec = CLIENT_LOGOS[clientId];
  if (!spec) return null;
  const filename = spec.kind === 'themed' ? `${spec.name}-${effectiveTheme}` : spec.name;
  return `/client-logos/${filename}.png`;
}
