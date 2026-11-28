import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AppearanceMode, ThemeId } from '../rpc/types';
import type { ColorScheme, ThemeChoice, ThemeKey } from './themes';
import { applyChoice, choiceOf, normalizeThemeId, resolveTheme, type ThemeState } from './themeState';

const NUM_RUNS = 200;

const VALID_KEYS: readonly ThemeKey[] = ['light', 'dark', 'kiroween'];
const VALID_SCHEMES: readonly ColorScheme[] = ['light', 'dark'];
const SCHEME_OF_KEY: Record<ThemeKey, ColorScheme> = { light: 'light', dark: 'dark', kiroween: 'dark' };

/** Theme_Id 生成器：任意值经 normalizeThemeId 规范化，并显式覆盖两个合法取值。 */
const themeIdArb: fc.Arbitrary<ThemeId> = fc.oneof(
  fc.anything().map((value) => normalizeThemeId(value)),
  fc.constantFrom<ThemeId>('default', 'kiroween'),
);
const appearanceModeArb: fc.Arbitrary<AppearanceMode> = fc.constantFrom<AppearanceMode>('light', 'dark', 'system');

describe('resolveTheme properties', () => {
  // Feature: theme-system-and-motion-redesign, Property 1: resolveTheme 全定义且 Kiroween 恒为深色
  // For any (themeId, appearanceMode, systemDark), resolveTheme returns a valid ResolvedTheme;
  // when themeId === 'kiroween' the result is always { key: 'kiroween', scheme: 'dark' }.
  // **Validates: Requirements 4.2, 6.1, 1.3**
  it('Property 1: is total, key/scheme consistent, and Kiroween is always dark', () => {
    fc.assert(
      fc.property(themeIdArb, appearanceModeArb, fc.boolean(), (themeId, mode, systemDark) => {
        let resolved: ReturnType<typeof resolveTheme> | undefined;
        expect(() => {
          resolved = resolveTheme(themeId, mode, systemDark);
        }).not.toThrow();
        if (!resolved) throw new Error('resolveTheme returned no value');

        expect(VALID_KEYS).toContain(resolved.key);
        expect(VALID_SCHEMES).toContain(resolved.scheme);
        expect(resolved.scheme).toBe(SCHEME_OF_KEY[resolved.key]);

        if (themeId === 'kiroween') {
          expect(resolved).toEqual({ key: 'kiroween', scheme: 'dark' });
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

/** 一次操作：用户选择、操作系统明暗变化，或退出并重启（只保留持久化字段，systemDark 取自系统）。 */
type ThemeAction =
  | { kind: 'select'; choice: ThemeChoice }
  | { kind: 'systemDark'; dark: boolean }
  | { kind: 'restart'; systemDark: boolean };

const themeChoiceArb: fc.Arbitrary<ThemeChoice> = fc.constantFrom<ThemeChoice>('light', 'dark', 'system', 'kiroween');
const themeActionArb: fc.Arbitrary<ThemeAction> = fc.oneof(
  { weight: 3, arbitrary: themeChoiceArb.map((choice): ThemeAction => ({ kind: 'select', choice })) },
  { weight: 2, arbitrary: fc.boolean().map((dark): ThemeAction => ({ kind: 'systemDark', dark })) },
  { weight: 1, arbitrary: fc.boolean().map((systemDark): ThemeAction => ({ kind: 'restart', systemDark })) },
);
const initialStateArb: fc.Arbitrary<ThemeState> = fc.record({
  themeId: fc.constantFrom<ThemeId>('default', 'kiroween'),
  appearanceMode: appearanceModeArb,
  systemDark: fc.boolean(),
});

describe('theme selection sequence properties', () => {
  // Feature: theme-system-and-motion-redesign, Property 2: 离开 Kiroween 恢复原外观，Kiroween 期间忽略系统明暗
  // For any random sequence of selections (light / dark / system / kiroween), OS appearance changes
  // and restarts: leaving Kiroween applies the chosen appearance and the appearanceMode stored while
  // Kiroween is active equals the one active right before entering (also across restarts); while
  // Kiroween is active, OS appearance changes never change the resolved key.
  // **Validates: Requirements 4.4, 4.5, 4.7**
  it('Property 2: leaving Kiroween restores appearance, and Kiroween ignores OS appearance', () => {
    fc.assert(
      fc.property(initialStateArb, fc.array(themeActionArb, { minLength: 1, maxLength: 40 }), (initial, actions) => {
        let state: ThemeState = initial;
        // 进入 Kiroween 前生效的外观模式；初始即处于 Kiroween 时，取已持久化的值。
        let modeBeforeKiroween: AppearanceMode | null = state.themeId === 'kiroween' ? state.appearanceMode : null;

        for (const action of actions) {
          const before = state;
          const keyBefore = resolveTheme(before.themeId, before.appearanceMode, before.systemDark).key;

          switch (action.kind) {
            case 'select':
              if (action.choice === 'kiroween' && before.themeId !== 'kiroween') {
                modeBeforeKiroween = before.appearanceMode;
              }
              state = applyChoice(before, action.choice);
              expect(state.systemDark).toBe(before.systemDark);
              if (action.choice === 'kiroween') {
                // 选 Kiroween 从不改变 appearanceMode（需求 4.5）。
                expect(state.appearanceMode).toBe(before.appearanceMode);
              } else {
                // 选浅色 / 深色 / 跟随系统（包括离开 Kiroween）即应用所选项（需求 4.4）。
                expect(state.themeId).toBe('default');
                expect(state.appearanceMode).toBe(action.choice);
                expect(resolveTheme(state.themeId, state.appearanceMode, state.systemDark)).toEqual(
                  resolveTheme('default', action.choice, state.systemDark),
                );
                modeBeforeKiroween = null;
              }
              break;
            case 'systemDark':
              state = { ...before, systemDark: action.dark };
              if (before.themeId === 'kiroween') {
                // Kiroween 期间系统明暗变化不改变显示（需求 4.7）。
                expect(resolveTheme(state.themeId, state.appearanceMode, state.systemDark).key).toBe('kiroween');
                expect(resolveTheme(state.themeId, state.appearanceMode, state.systemDark).key).toBe(keyBefore);
              }
              break;
            case 'restart':
              // 重启后只有持久化字段保留，systemDark 由系统重新给出。
              state = { themeId: before.themeId, appearanceMode: before.appearanceMode, systemDark: action.systemDark };
              break;
          }

          // Kiroween 激活期间，保存的 appearanceMode 始终等于进入前生效的值（需求 4.5）。
          if (state.themeId === 'kiroween') {
            expect(modeBeforeKiroween).not.toBeNull();
            expect(state.appearanceMode).toBe(modeBeforeKiroween);
            expect(resolveTheme(state.themeId, state.appearanceMode, state.systemDark).key).toBe('kiroween');
          }

          // choiceOf 恰在 themeId 为 kiroween 时返回 'kiroween'。
          const choice = choiceOf(state);
          expect(choice === 'kiroween').toBe(state.themeId === 'kiroween');
          if (state.themeId !== 'kiroween') expect(choice).toBe(state.appearanceMode);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
