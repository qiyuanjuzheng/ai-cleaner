import { describe, expect, it } from 'vitest';
import {
  DARK_THEME,
  KIROWEEN_THEME,
  LIGHT_THEME,
  SYSTEM_OPTION_LABEL,
  THEME_OPTIONS,
  THEME_REGISTRY,
  deriveThemeOptions,
  type ThemeDefinition,
} from './themes';

describe('Theme_Registry', () => {
  it('registers the light, dark and Kiroween themes in display order', () => {
    expect(THEME_REGISTRY.map((definition) => definition.id)).toEqual(['light', 'dark', 'kiroween']);
  });

  it('gives Kiroween only a dark scheme and a seasonal window of Oct 25 – Dec 15', () => {
    const kiroweenEntries = THEME_REGISTRY.filter((definition) => definition.themeId === 'kiroween');
    expect(kiroweenEntries).toHaveLength(1);
    expect(kiroweenEntries[0].scheme).toBe('dark');
    expect(KIROWEEN_THEME.seasonal).toEqual({ start: { month: 10, day: 25 }, end: { month: 12, day: 15 } });
  });
});

describe('THEME_OPTIONS (Requirement 1.10)', () => {
  it('lists 浅色磨砂, 深色极光, 跟随系统 and Kiroween in order', () => {
    expect(THEME_OPTIONS.map((option) => option.choice)).toEqual(['light', 'dark', 'system', 'kiroween']);
    expect(THEME_OPTIONS.map((option) => option.label)).toEqual(['浅色磨砂', '深色极光', '跟随系统', 'Kiroween']);
  });

  it('gives the 跟随系统 option the light preview followed by the dark preview', () => {
    const system = THEME_OPTIONS.find((option) => option.choice === 'system');
    expect(system?.previews).toEqual([LIGHT_THEME.preview, DARK_THEME.preview]);
  });

  it('gives every other option exactly its own preview', () => {
    expect(THEME_OPTIONS.find((option) => option.choice === 'light')?.previews).toEqual([LIGHT_THEME.preview]);
    expect(THEME_OPTIONS.find((option) => option.choice === 'dark')?.previews).toEqual([DARK_THEME.preview]);
    expect(THEME_OPTIONS.find((option) => option.choice === 'kiroween')?.previews).toEqual([KIROWEEN_THEME.preview]);
  });
});

describe('deriveThemeOptions', () => {
  // 用一个与 Kiroween 共享 Theme_Id 的新条目模拟“新增注册记录”，ThemeId 类型无需扩展。
  const extraTheme: ThemeDefinition = {
    ...KIROWEEN_THEME,
    id: 'kiroween-midnight',
    label: '午夜幽灵',
    caption: '额外注册的测试主题',
    preview: { canvas: '#000000', sidebar: '#111111', card: '#222222', accent: '#333333', accentAlt: '#444444' },
  };

  it('shows a newly registered theme without touching panel code', () => {
    const options = deriveThemeOptions([...THEME_REGISTRY, extraTheme]);
    expect(options.map((option) => option.label)).toEqual([
      '浅色磨砂',
      '深色极光',
      SYSTEM_OPTION_LABEL,
      'Kiroween',
      '午夜幽灵',
    ]);
    expect(options[4].previews).toEqual([extraTheme.preview]);
  });

  it('inserts 跟随系统 after the last default entry regardless of position', () => {
    const options = deriveThemeOptions([KIROWEEN_THEME, LIGHT_THEME, DARK_THEME]);
    expect(options.map((option) => option.choice)).toEqual(['kiroween', 'light', 'dark', 'system']);
  });

  it('omits 跟随系统 when the light default is missing', () => {
    const options = deriveThemeOptions([DARK_THEME, KIROWEEN_THEME]);
    expect(options.map((option) => option.choice)).toEqual(['dark', 'kiroween']);
  });

  it('omits 跟随系统 when the dark default is missing', () => {
    const options = deriveThemeOptions([LIGHT_THEME, KIROWEEN_THEME]);
    expect(options.map((option) => option.choice)).toEqual(['light', 'kiroween']);
  });

  it('returns no options for an empty registry', () => {
    expect(deriveThemeOptions([])).toEqual([]);
  });
});
