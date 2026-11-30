import { afterEach, describe, expect, it } from 'vitest';
import { applyThemeToRoot } from './themeRoot';
import { resolveTheme } from './themeState';

describe('applyThemeToRoot (Requirement 1.3)', () => {
  afterEach(() => {
    delete document.documentElement.dataset.themeKey;
    delete document.documentElement.dataset.theme;
  });

  it('writes data-theme-key and data-theme in a single synchronous call', () => {
    const result = applyThemeToRoot(resolveTheme('default', 'dark', false));
    expect(result).toBeUndefined();
    const root = document.documentElement;
    expect(root.getAttribute('data-theme-key')).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');
  });

  it('writes the Kiroween key with the dark scheme', () => {
    applyThemeToRoot(resolveTheme('kiroween', 'light', false));
    const root = document.documentElement;
    expect(root.getAttribute('data-theme-key')).toBe('kiroween');
    expect(root.getAttribute('data-theme')).toBe('dark');
  });

  it('overwrites both attributes from a previous call', () => {
    const root = document.documentElement;
    applyThemeToRoot({ key: 'kiroween', scheme: 'dark' });
    applyThemeToRoot({ key: 'light', scheme: 'light' });
    expect(root.getAttribute('data-theme-key')).toBe('light');
    expect(root.getAttribute('data-theme')).toBe('light');
  });

  it('targets the element passed as root', () => {
    const el = document.createElement('div');
    applyThemeToRoot({ key: 'dark', scheme: 'dark' }, el);
    expect(el.dataset.themeKey).toBe('dark');
    expect(el.dataset.theme).toBe('dark');
    expect(document.documentElement.hasAttribute('data-theme-key')).toBe(false);
  });
});
