import type { ComponentType } from 'react';
import type { ThemeId } from '../rpc/types';
import type { CelebrationComponent } from '../components/CelebrationBurst';
import { KiroweenDecorations } from '../components/decorations/KiroweenDecorations';
import { GhostBurst } from '../components/decorations/GhostBurst';
import {
  CIRCLE_TRANSITION,
  DAWN_TRANSITION,
  SUMMON_TRANSITION,
  type TransitionKind,
  type TransitionSpec,
} from './themeTransition';

/**
 * Theme_Registry（需求 1.9、1.10、2.1、2.2、6.1）。
 *
 * 纯数据模块：不访问 DOM，不读取全局状态。主题解析与选择逻辑见 `lib/themeState.ts`。
 */

/** 写入 `data-theme-key`，选择 `styles/tokens.css` 中的令牌块。 */
export type ThemeKey = 'light' | 'dark' | 'kiroween';

/** 主题面板与原生菜单中的可选项。“跟随系统”是选项，不是调色板。 */
export type ThemeChoice = 'light' | 'dark' | 'system' | 'kiroween';

/** 写入 `data-theme`，决定 `color-scheme` 与客户端 Logo 变体。 */
export type ColorScheme = 'light' | 'dark';

export type { TransitionKind, TransitionSpec };

/** 本地日期的月（1–12）与日。 */
export interface MonthDay {
  month: number;
  day: number;
}

/** 季节性主题的时间窗口，两端都包含在内。 */
export interface SeasonalSpec {
  start: MonthDay;
  end: MonthDay;
}

/** Preview_Card 绘制迷你窗口所用的配色。 */
export interface ThemePreview {
  canvas: string;
  sidebar: string;
  card: string;
  accent: string;
  accentAlt: string;
}

export interface ThemeDefinition {
  /** 注册表条目 id。 */
  id: string;
  /** 该主题对应的持久化 Theme_Id；浅色与深色同属 `default`。 */
  themeId: ThemeId;
  key: ThemeKey;
  label: string;
  /** Preview_Card 的说明文字，与 label 一起组成可访问名称。 */
  caption: string;
  /** 色彩方案，同时决定客户端 Logo 变体（`data-theme`）。 */
  scheme: ColorScheme;
  preview: ThemePreview;
  /** 装饰层组件，仅 Kiroween 提供；App 在该主题生效时挂载。 */
  decoration?: ComponentType;
  /** 清理成功的庆祝效果；未提供时使用默认粒子迸发（需求 9.11，Kiroween 版本由任务 11 接入）。 */
  celebration?: CelebrationComponent;
  /** 进入该主题时使用的过渡。 */
  transitionIn: TransitionSpec;
  /** 离开该主题时使用的过渡。 */
  transitionOut: TransitionSpec;
  seasonal?: SeasonalSpec;
}

/** 主题面板中的一张 Preview_Card。 */
export interface ThemeOption {
  choice: ThemeChoice;
  label: string;
  caption: string;
  /** 一项为单主题预览；“跟随系统”依次为浅色与深色，沿对角线拼接。 */
  previews: readonly ThemePreview[];
  /** 与 `previews` 一一对应的主题 key，决定每个迷你窗口播放哪种装饰动画（需求 10.3）。 */
  previewKeys: readonly ThemeKey[];
}

export const LIGHT_THEME: ThemeDefinition = {
  id: 'light',
  themeId: 'default',
  key: 'light',
  label: '浅色磨砂',
  caption: '明亮通透的磨砂玻璃',
  scheme: 'light',
  preview: {
    canvas: '#f2f4f9',
    sidebar: '#e6eaf2',
    card: '#ffffff',
    accent: '#059669',
    // 与浅色 `--chart-2` 一致（旧值 #0ea5e9 在 canvas 上只有 2.52:1）。
    accentAlt: '#0284c7',
  },
  transitionIn: CIRCLE_TRANSITION,
  transitionOut: CIRCLE_TRANSITION,
};

export const DARK_THEME: ThemeDefinition = {
  id: 'dark',
  themeId: 'default',
  key: 'dark',
  label: '深色极光',
  caption: '深邃夜色与流动极光',
  scheme: 'dark',
  preview: {
    canvas: '#0b0d13',
    sidebar: '#12151e',
    card: '#1a1e29',
    accent: '#34d399',
    accentAlt: '#38bdf8',
  },
  transitionIn: CIRCLE_TRANSITION,
  transitionOut: CIRCLE_TRANSITION,
};

export const KIROWEEN_THEME: ThemeDefinition = {
  id: 'kiroween',
  themeId: 'kiroween',
  key: 'kiroween',
  label: 'Kiroween',
  caption: '幽灵、南瓜与蝙蝠的万圣夜',
  // 需求 6.1：Kiroween 只有深色方案。
  scheme: 'dark',
  preview: {
    canvas: '#0c0814',
    sidebar: '#150e22',
    card: '#1f1530',
    accent: '#9046ff',
    accentAlt: '#ff9a3c',
  },
  decoration: KiroweenDecorations,
  // 需求 6.11：清理成功以小幽灵上浮取代默认粒子迸发。
  celebration: GhostBurst,
  transitionIn: SUMMON_TRANSITION,
  transitionOut: DAWN_TRANSITION,
  seasonal: {
    start: { month: 10, day: 25 },
    end: { month: 12, day: 15 },
  },
};

/** 注册顺序即面板与菜单中的显示顺序。 */
export const THEME_REGISTRY: readonly ThemeDefinition[] = [LIGHT_THEME, DARK_THEME, KIROWEEN_THEME];

export const SYSTEM_OPTION_LABEL = '跟随系统';
export const SYSTEM_OPTION_CAPTION = '随系统的浅色或深色外观自动切换';

function choiceForDefinition(definition: ThemeDefinition): ThemeChoice {
  return definition.themeId === 'default' ? definition.key : definition.themeId;
}

/**
 * 由注册表派生面板选项（需求 1.10）。
 *
 * 每个注册项一张卡片，按注册顺序排列。`default` 主题同时注册了浅色与深色方案时，
 * 在其最后一项之后插入“跟随系统”，预览依次为浅色与深色。
 */
export function deriveThemeOptions(registry: readonly ThemeDefinition[]): readonly ThemeOption[] {
  const defaults = registry.filter((definition) => definition.themeId === 'default');
  const lightDefault = defaults.find((definition) => definition.scheme === 'light');
  const darkDefault = defaults.find((definition) => definition.scheme === 'dark');
  const lastDefault = defaults[defaults.length - 1];

  const options: ThemeOption[] = [];
  for (const definition of registry) {
    options.push({
      choice: choiceForDefinition(definition),
      label: definition.label,
      caption: definition.caption,
      previews: [definition.preview],
      previewKeys: [definition.key],
    });
    if (definition === lastDefault && lightDefault && darkDefault) {
      options.push({
        choice: 'system',
        label: SYSTEM_OPTION_LABEL,
        caption: SYSTEM_OPTION_CAPTION,
        previews: [lightDefault.preview, darkDefault.preview],
        previewKeys: [lightDefault.key, darkDefault.key],
      });
    }
  }
  return options;
}

/** 面板选项：浅色磨砂、深色极光、跟随系统、Kiroween。 */
export const THEME_OPTIONS: readonly ThemeOption[] = deriveThemeOptions(THEME_REGISTRY);

/** 按 `data-theme-key` 查找注册项。 */
export function themeDefinitionForKey(
  key: ThemeKey,
  registry: readonly ThemeDefinition[] = THEME_REGISTRY
): ThemeDefinition | undefined {
  return registry.find((definition) => definition.key === key);
}

/** 选项的显示名称，取自注册表（替代旧的 `appearanceDisplayName`）。 */
export function themeOptionLabel(choice: ThemeChoice, options: readonly ThemeOption[] = THEME_OPTIONS): string {
  return options.find((option) => option.choice === choice)?.label ?? choice;
}
