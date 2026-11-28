import type { AppearanceMode, ThemeId } from '../rpc/types';
import { THEME_REGISTRY, type ColorScheme, type ThemeChoice, type ThemeKey, type TransitionKind } from './themes';

/**
 * 主题状态的解析与选择（需求 4.1–4.5、5.4）。
 *
 * 全部为纯函数：不访问 DOM，不读取全局状态。由 `applyThemeToRoot` 与 ThemeController 接入。
 */

export interface ThemeState {
  themeId: ThemeId;
  appearanceMode: AppearanceMode;
  /** 最近一次 `prefers-color-scheme: dark` 的结果；Kiroween 期间也持续更新。 */
  systemDark: boolean;
}

export interface ResolvedTheme {
  /** 写入 `data-theme-key`。 */
  key: ThemeKey;
  /** 写入 `data-theme`。 */
  scheme: ColorScheme;
}

export const DEFAULT_THEME_ID: ThemeId = 'default';

/**
 * 把任意值规范化为 Theme_Id（需求 5.4）：不属于 Theme_Registry 的值回退到默认主题。
 */
export function normalizeThemeId(value: unknown): ThemeId {
  const match = THEME_REGISTRY.find((definition) => definition.themeId === value);
  return match ? match.themeId : DEFAULT_THEME_ID;
}

/**
 * 解析当前应显示的主题（需求 4.2）。Kiroween 始终为深色，忽略外观模式与系统外观。
 */
export function resolveTheme(themeId: ThemeId, mode: AppearanceMode, systemDark: boolean): ResolvedTheme {
  if (themeId === 'kiroween') return { key: 'kiroween', scheme: 'dark' };
  const scheme: ColorScheme = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
  return { key: scheme, scheme };
}

/**
 * 主题面板与原生菜单中应标记为选中的项（需求 4.3）。Kiroween 期间只有 Kiroween 被选中。
 */
export function choiceOf(state: Pick<ThemeState, 'themeId' | 'appearanceMode'>): ThemeChoice {
  return state.themeId === 'kiroween' ? 'kiroween' : state.appearanceMode;
}

/**
 * 应用一次用户选择（需求 4.1、4.4、4.5）。
 *
 * - 选 Kiroween 只改 `themeId`，保留 `appearanceMode`，离开时即可恢复进入前的外观。
 * - 选浅色 / 深色 / 跟随系统时设置 `themeId = 'default'` 与对应的 `appearanceMode`。
 *
 * `systemDark` 原样保留。
 */
export function applyChoice(state: ThemeState, choice: ThemeChoice): ThemeState {
  if (choice === 'kiroween') return { ...state, themeId: 'kiroween' };
  return { ...state, themeId: 'default', appearanceMode: choice };
}

/**
 * 两个主题键之间使用的过渡类型；键相同时返回 `null`（不过渡）。
 *
 * 进入 Kiroween 为 `'summon'`，离开 Kiroween 为 `'dawn'`，浅色与深色之间为 `'circle'`。
 * 系统外观变化只在 `themeId === 'default'` 时改变解析结果，键只会在浅色与深色之间变化，
 * 因此只会得到 `'circle'`（需求 4.8）。
 */
export function transitionKindBetween(from: ThemeKey, to: ThemeKey): TransitionKind | null {
  if (from === to) return null;
  if (to === 'kiroween') return 'summon';
  if (from === 'kiroween') return 'dawn';
  return 'circle';
}
