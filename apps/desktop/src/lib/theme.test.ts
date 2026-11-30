import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACCENT_TOKENS,
  CATEGORY_COLORS,
  EXCLUDED_ACCENT_FILL,
  EXCLUDED_ACCENT_TEXT,
  RECOMMENDATION_FILL,
  RECOMMENDATION_TEXT,
  accentColorForToken,
  clientAccentById,
} from './theme';

const tokensCss = fs.readFileSync(path.resolve(__dirname, '../styles/tokens.css'), 'utf8');

const THEME_KEYS = ['light', 'dark', 'kiroween'] as const;

function themeBlock(key: (typeof THEME_KEYS)[number]): string {
  const start = tokensCss.indexOf(`:root[data-theme-key='${key}']`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = tokensCss.indexOf('\n}', start);
  return tokensCss.slice(start, end);
}

function tokenName(value: string): string {
  const match = /^var\((--[A-Za-z0-9-]+)\)$/.exec(value);
  expect(match, `${value} should be a bare var(--token) reference`).not.toBeNull();
  return match![1];
}

function expectDefinedInEveryTheme(value: string) {
  const name = tokenName(value);
  for (const key of THEME_KEYS) {
    expect(themeBlock(key), `${name} missing in ${key} theme`).toMatch(new RegExp(`${name}\\s*:`));
  }
}

describe('lib/theme color maps', () => {
  it('maps recommendation tiers to fill and text tokens', () => {
    expect(RECOMMENDATION_FILL).toEqual({
      recommended: 'var(--fill-recommended)',
      reviewSuggested: 'var(--fill-review)',
      notRecommended: 'var(--fill-risk)',
    });
    expect(RECOMMENDATION_TEXT).toEqual({
      recommended: 'var(--text-recommended)',
      reviewSuggested: 'var(--text-review)',
      notRecommended: 'var(--text-risk)',
    });
    expect(EXCLUDED_ACCENT_FILL).toBe('var(--fill-excluded)');
    expect(EXCLUDED_ACCENT_TEXT).toBe('var(--text-excluded)');
  });

  it('maps every category to its --cat-* token', () => {
    for (const [category, value] of Object.entries(CATEGORY_COLORS)) {
      expect(value).toBe(`var(--cat-${category})`);
    }
  });

  it('only references tokens defined in every theme block of tokens.css', () => {
    const values = [
      ...Object.values(RECOMMENDATION_FILL),
      ...Object.values(RECOMMENDATION_TEXT),
      ...Object.values(CATEGORY_COLORS),
      EXCLUDED_ACCENT_FILL,
      EXCLUDED_ACCENT_TEXT,
      ...[...ACCENT_TOKENS].map(accentColorForToken),
    ];
    for (const value of values) expectDefinedInEveryTheme(value);
  });
});

describe('client accent tokens', () => {
  it('returns var(--client-accent-<token>) for known tokens', () => {
    expect(accentColorForToken('cursor')).toBe('var(--client-accent-cursor)');
    expect(accentColorForToken('claudeDesktop')).toBe('var(--client-accent-claudeDesktop)');
  });

  it('falls back to the custom accent for unknown tokens', () => {
    expect(accentColorForToken('unknown-client')).toBe('var(--client-accent-custom)');
    expect(accentColorForToken('constructor')).toBe('var(--client-accent-custom)');
  });

  it('resolves client ids to their accent token', () => {
    expect(clientAccentById('claude-code')).toBe('var(--client-accent-claude)');
    expect(clientAccentById('lm-studio')).toBe('var(--client-accent-lmstudio)');
    expect(clientAccentById('codex')).toBe('var(--client-accent-codex)');
    expect(clientAccentById('custom-123')).toBe('var(--client-accent-custom)');
    expect(clientAccentById('other-ai-temp')).toBe('var(--client-accent-tempAI)');
    expect(clientAccentById('system-tmp-unattributed')).toBe('var(--client-accent-tempUnattributed)');
  });
});
