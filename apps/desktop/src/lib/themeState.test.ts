import { describe, expect, it } from 'vitest';
import type { AppearanceMode, ThemeId } from '../rpc/types';
import type { ThemeChoice, ThemeKey, TransitionKind } from './themes';
import {
  applyChoice,
  choiceOf,
  normalizeThemeId,
  resolveTheme,
  transitionKindBetween,
  type ResolvedTheme,
  type ThemeState,
} from './themeState';

describe('normalizeThemeId (Requirement 5.4)', () => {
  it.each<[unknown, ThemeId]>([
    [undefined, 'default'],
    [null, 'default'],
    [42, 'default'],
    ['', 'default'],
    ['Kiroween', 'default'],
    ['halloween', 'default'],
    ['kiroween', 'kiroween'],
    ['default', 'default'],
  ])('normalizes %j to %s', (value, expected) => {
    expect(normalizeThemeId(value)).toBe(expected);
  });
});

describe('resolveTheme (Requirement 4.2)', () => {
  const truthTable: Array<[ThemeId, AppearanceMode, boolean, ResolvedTheme]> = [
    ['default', 'light', false, { key: 'light', scheme: 'light' }],
    ['default', 'light', true, { key: 'light', scheme: 'light' }],
    ['default', 'dark', false, { key: 'dark', scheme: 'dark' }],
    ['default', 'dark', true, { key: 'dark', scheme: 'dark' }],
    ['default', 'system', false, { key: 'light', scheme: 'light' }],
    ['default', 'system', true, { key: 'dark', scheme: 'dark' }],
    ['kiroween', 'light', false, { key: 'kiroween', scheme: 'dark' }],
    ['kiroween', 'light', true, { key: 'kiroween', scheme: 'dark' }],
    ['kiroween', 'dark', false, { key: 'kiroween', scheme: 'dark' }],
    ['kiroween', 'dark', true, { key: 'kiroween', scheme: 'dark' }],
    ['kiroween', 'system', false, { key: 'kiroween', scheme: 'dark' }],
    ['kiroween', 'system', true, { key: 'kiroween', scheme: 'dark' }],
  ];

  it.each(truthTable)('themeId=%s mode=%s systemDark=%s', (themeId, mode, systemDark, expected) => {
    expect(resolveTheme(themeId, mode, systemDark)).toEqual(expected);
  });
});

describe('choiceOf (Requirement 4.3)', () => {
  const table: Array<[ThemeId, AppearanceMode, ThemeChoice]> = [
    ['default', 'light', 'light'],
    ['default', 'dark', 'dark'],
    ['default', 'system', 'system'],
    ['kiroween', 'light', 'kiroween'],
    ['kiroween', 'dark', 'kiroween'],
    ['kiroween', 'system', 'kiroween'],
  ];

  it.each(table)('themeId=%s mode=%s → %s', (themeId, appearanceMode, expected) => {
    expect(choiceOf({ themeId, appearanceMode })).toBe(expected);
  });
});

describe('applyChoice (Requirements 4.4, 4.5)', () => {
  const modes: AppearanceMode[] = ['light', 'dark', 'system'];

  it.each(modes)('selecting Kiroween from %s keeps appearanceMode and systemDark', (mode) => {
    const start: ThemeState = { themeId: 'default', appearanceMode: mode, systemDark: true };
    expect(applyChoice(start, 'kiroween')).toEqual({ themeId: 'kiroween', appearanceMode: mode, systemDark: true });
  });

  it.each(modes)('entering then leaving Kiroween restores the previous %s appearance', (mode) => {
    const start: ThemeState = { themeId: 'default', appearanceMode: mode, systemDark: false };
    const inKiroween = applyChoice(start, 'kiroween');
    // 离开 Kiroween 时，恢复的选择即进入前的 choiceOf。
    const restored = applyChoice(inKiroween, choiceOf(start));
    expect(restored).toEqual(start);
  });

  it('keeps the pre-Kiroween appearance across a restart (state round-trips through settings)', () => {
    const inKiroween = applyChoice({ themeId: 'default', appearanceMode: 'dark', systemDark: false }, 'kiroween');
    // 重启后只读回持久化的 themeId 与 appearanceMode，systemDark 由当前系统决定。
    const rebooted: ThemeState = { themeId: inKiroween.themeId, appearanceMode: inKiroween.appearanceMode, systemDark: true };
    expect(choiceOf(rebooted)).toBe('kiroween');
    expect(rebooted.appearanceMode).toBe('dark');
  });

  it.each<[Exclude<ThemeChoice, 'kiroween'>, ResolvedTheme]>([
    ['light', { key: 'light', scheme: 'light' }],
    ['dark', { key: 'dark', scheme: 'dark' }],
    ['system', { key: 'dark', scheme: 'dark' }],
  ])('leaving Kiroween via %s applies that choice', (choice, resolved) => {
    const inKiroween: ThemeState = { themeId: 'kiroween', appearanceMode: 'light', systemDark: true };
    const next = applyChoice(inKiroween, choice);
    expect(next).toEqual({ themeId: 'default', appearanceMode: choice, systemDark: true });
    expect(choiceOf(next)).toBe(choice);
    expect(resolveTheme(next.themeId, next.appearanceMode, next.systemDark)).toEqual(resolved);
  });

  it('does not mutate the input state', () => {
    const start: ThemeState = { themeId: 'default', appearanceMode: 'light', systemDark: false };
    const snapshot = { ...start };
    applyChoice(start, 'dark');
    applyChoice(start, 'kiroween');
    expect(start).toEqual(snapshot);
  });
});

describe('transitionKindBetween', () => {
  const table: Array<[ThemeKey, ThemeKey, TransitionKind | null]> = [
    ['light', 'light', null],
    ['light', 'dark', 'circle'],
    ['light', 'kiroween', 'summon'],
    ['dark', 'light', 'circle'],
    ['dark', 'dark', null],
    ['dark', 'kiroween', 'summon'],
    ['kiroween', 'light', 'dawn'],
    ['kiroween', 'dark', 'dawn'],
    ['kiroween', 'kiroween', null],
  ];

  it.each(table)('%s → %s is %s', (from, to, expected) => {
    expect(transitionKindBetween(from, to)).toBe(expected);
  });
});
