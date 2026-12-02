import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InstalledPluginDTO } from '../rpc/types';
import {
  ACCENT_TOKENS,
  CATEGORY_COLORS,
  EXCLUDED_ACCENT_FILL,
  EXCLUDED_ACCENT_TEXT,
  RECOMMENDATION_FILL,
  RECOMMENDATION_TEXT,
  accentColorForToken,
  clientAccentById,
  resolveClientLogoSrc,
  resolveThemedPluginLogoSrc,
  setPluginBrandingCatalog,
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

describe('dynamic plugin branding catalog', () => {
  afterEach(() => {
    setPluginBrandingCatalog([]);
  });

  function makeClientPlugin(overrides: Partial<InstalledPluginDTO> = {}): InstalledPluginDTO {
    return {
      id: 'acme-ai',
      kind: 'client',
      version: '1.0.0',
      name: 'Acme AI',
      description: 'Acme AI cleanup rules',
      enabled: true,
      status: 'active',
      trustTier: 'officialRegistry',
      tampered: false,
      ruleCount: 2,
      droppedRules: [],
      hasUninstall: false,
      uninstallActive: false,
      locales: {},
      ...overrides,
    };
  }

  it('resolves valid #RRGGBB accent colors and themed PNG data URLs for client plugins', () => {
    const defaultPng = 'data:image/png;base64,iVBORw0KGgo=';
    const lightPng = 'data:image/png;base64,bGlnaHRwbmc=';
    const darkPng = 'data:image/png;base64,ZGFya3BuZw==';

    setPluginBrandingCatalog([
      makeClientPlugin({
        id: 'acme-themed',
        accentColor: '#3B82F6',
        logoDataUrl: defaultPng,
        logoLightDataUrl: lightPng,
        logoDarkDataUrl: darkPng,
      }),
      makeClientPlugin({
        id: 'acme-default-only',
        accentColor: '#10b981',
        logoDataUrl: defaultPng,
      }),
      makeClientPlugin({
        id: 'acme-dark-fallback',
        logoDarkDataUrl: darkPng,
      }),
      makeClientPlugin({
        id: 'acme-light-fallback',
        logoLightDataUrl: lightPng,
      }),
    ]);

    expect(clientAccentById('acme-themed')).toBe('#3B82F6');
    expect(clientAccentById('acme-default-only')).toBe('#10b981');
    expect(resolveClientLogoSrc('acme-themed', 'light')).toBe(lightPng);
    expect(resolveClientLogoSrc('acme-themed', 'dark')).toBe(darkPng);
    expect(resolveClientLogoSrc('acme-default-only', 'light')).toBe(defaultPng);
    expect(resolveClientLogoSrc('acme-default-only', 'dark')).toBe(defaultPng);
    expect(resolveClientLogoSrc('acme-dark-fallback', 'light')).toBe(darkPng);
    expect(resolveClientLogoSrc('acme-light-fallback', 'dark')).toBe(lightPng);
  });

  it('rejects invalid accent colors and non-PNG data URLs', () => {
    setPluginBrandingCatalog([
      makeClientPlugin({
        id: 'bad-js-accent',
        accentColor: 'javascript:alert(1)',
        logoDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      }),
      makeClientPlugin({
        id: 'bad-named-accent',
        accentColor: 'red',
        logoLightDataUrl: 'https://evil.example/logo.png',
        logoDarkDataUrl: 'javascript:alert(1)',
      }),
      makeClientPlugin({
        id: 'bad-short-hex',
        accentColor: '#fff',
        logoDataUrl: 'data:image/png;base64,',
      }),
    ]);

    expect(clientAccentById('bad-js-accent')).toBe('var(--client-accent-custom)');
    expect(clientAccentById('bad-named-accent')).toBe('var(--client-accent-custom)');
    expect(clientAccentById('bad-short-hex')).toBe('var(--client-accent-custom)');

    expect(resolveClientLogoSrc('bad-js-accent', 'light')).toBeNull();
    expect(resolveClientLogoSrc('bad-named-accent', 'light')).toBeNull();
    expect(resolveClientLogoSrc('bad-named-accent', 'dark')).toBeNull();
    expect(resolveClientLogoSrc('bad-short-hex', 'dark')).toBeNull();
  });

  it('ignores extension plugins and never overrides built-in client branding', () => {
    const validPng = 'data:image/png;base64,iVBORw0KGgo=';
    setPluginBrandingCatalog([
      makeClientPlugin({
        id: 'cursor',
        accentColor: '#FF00FF',
        logoDataUrl: validPng,
      }),
      makeClientPlugin({
        id: 'cursor-ext',
        kind: 'extension',
        extendsClientId: 'cursor',
        accentColor: '#123456',
        logoDataUrl: validPng,
      }),
    ]);

    expect(clientAccentById('cursor')).toBe('var(--client-accent-cursor)');
    expect(resolveClientLogoSrc('cursor', 'dark')).toBe('/client-logos/cursor-dark.png');
    expect(clientAccentById('cursor-ext')).toBe('var(--client-accent-custom)');
    expect(resolveClientLogoSrc('cursor-ext', 'light')).toBeNull();
  });

  it('clears previous branding entries on subsequent calls', () => {
    const validPng = 'data:image/png;base64,iVBORw0KGgo=';
    setPluginBrandingCatalog([
      makeClientPlugin({
        id: 'acme-temp',
        accentColor: '#2563EB',
        logoDataUrl: validPng,
      }),
    ]);
    expect(clientAccentById('acme-temp')).toBe('#2563EB');
    expect(resolveClientLogoSrc('acme-temp', 'light')).toBe(validPng);

    setPluginBrandingCatalog([]);
    expect(clientAccentById('acme-temp')).toBe('var(--client-accent-custom)');
    expect(resolveClientLogoSrc('acme-temp', 'light')).toBeNull();
  });

  it('uses sanitized fallback accent color for uninstalled clients without overriding built-in clients', () => {
    expect(clientAccentById('uninstalled-pack', '#9075FA')).toBe('#9075FA');
    expect(clientAccentById('uninstalled-pack', 'javascript:alert(1)')).toBe('var(--client-accent-custom)');
    expect(clientAccentById('cursor', '#9075FA')).toBe('var(--client-accent-cursor)');

    const lightPng = 'data:image/png;base64,bGlnaHQ=';
    const darkPng = 'data:image/png;base64,ZGFyaw==';
    expect(resolveThemedPluginLogoSrc({ logoLightDataUrl: lightPng, logoDarkDataUrl: darkPng }, 'light')).toBe(
      lightPng
    );
    expect(resolveThemedPluginLogoSrc({ logoLightDataUrl: lightPng, logoDarkDataUrl: darkPng }, 'dark')).toBe(
      darkPng
    );
    expect(resolveThemedPluginLogoSrc({ logoDataUrl: 'https://evil.example/a.png' }, 'light')).toBeNull();
  });
});
