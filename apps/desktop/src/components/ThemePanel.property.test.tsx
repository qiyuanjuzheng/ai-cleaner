import { cleanup, render, within } from '@testing-library/react';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppearanceMode, ThemeId } from '../rpc/types';
import {
  DARK_THEME,
  KIROWEEN_THEME,
  LIGHT_THEME,
  SYSTEM_OPTION_CAPTION,
  SYSTEM_OPTION_LABEL,
  deriveThemeOptions,
  type ThemeChoice,
  type ThemeDefinition,
  type ThemePreview,
} from '../lib/themes';
import { choiceOf, type ThemeState } from '../lib/themeState';
import { ThemePanel } from './ThemePanel';

const NUM_RUNS = 200;

const noop = () => {};

const colorArb: fc.Arbitrary<string> = fc
  .integer({ min: 0, max: 0xffffff })
  .map((value) => `#${value.toString(16).padStart(6, '0')}`);

const previewArb: fc.Arbitrary<ThemePreview> = fc.record({
  canvas: colorArb,
  sidebar: colorArb,
  card: colorArb,
  accent: colorArb,
  accentAlt: colorArb,
});

/**
 * 注册表中的一个槽位：缺席、使用内置定义，或使用合成定义。
 *
 * ThemeChoice 只有四个取值，且 `system` 由浅色 + 深色派生，所以每个可注册的 choice
 * （light / dark / kiroween）最多出现一次。合成定义沿用该槽位的 themeId / key / scheme，
 * 但替换 id、label、caption 与预览配色，验证面板渲染的是注册表内容而不是写死的文案。
 */
type Slot =
  | { kind: 'absent' }
  | { kind: 'builtin' }
  | { kind: 'synthetic'; label: string; caption: string; preview: ThemePreview };

const slotArb: fc.Arbitrary<Slot> = fc.oneof(
  fc.constant<Slot>({ kind: 'absent' }),
  fc.constant<Slot>({ kind: 'builtin' }),
  fc.record({
    kind: fc.constant('synthetic' as const),
    label: fc.string({ minLength: 1, maxLength: 24 }),
    caption: fc.string({ maxLength: 40 }),
    preview: previewArb,
  }),
);

function definitionFor(base: ThemeDefinition, slot: Slot): ThemeDefinition | null {
  switch (slot.kind) {
    case 'absent':
      return null;
    case 'builtin':
      return base;
    case 'synthetic':
      return {
        ...base,
        id: `synthetic-${base.id}`,
        label: slot.label,
        caption: slot.caption,
        preview: slot.preview,
      };
  }
}

/** 任意注册表：内置三项各自缺席 / 内置 / 合成，再任意排列。 */
const registryArb: fc.Arbitrary<readonly ThemeDefinition[]> = fc
  .tuple(slotArb, slotArb, slotArb)
  .map(([light, dark, kiroween]) =>
    [definitionFor(LIGHT_THEME, light), definitionFor(DARK_THEME, dark), definitionFor(KIROWEEN_THEME, kiroween)].filter(
      (definition): definition is ThemeDefinition => definition !== null,
    ),
  )
  .chain((definitions) => fc.shuffledSubarray(definitions, { minLength: definitions.length, maxLength: definitions.length }));

const themeStateArb: fc.Arbitrary<ThemeState> = fc.record({
  themeId: fc.constantFrom<ThemeId>('default', 'kiroween'),
  appearanceMode: fc.constantFrom<AppearanceMode>('light', 'dark', 'system'),
  systemDark: fc.boolean(),
});

interface ExpectedCard {
  choice: ThemeChoice;
  label: string;
  caption: string;
}

/**
 * 独立于 deriveThemeOptions 计算期望的卡片序列：每个注册项一张，按注册顺序；
 * 同时注册了浅色与深色 default 方案时，在最后一个 default 项之后插入“跟随系统”。
 */
function expectedCards(registry: readonly ThemeDefinition[]): ExpectedCard[] {
  const defaults = registry.filter((definition) => definition.themeId === 'default');
  const hasSystem =
    defaults.some((definition) => definition.scheme === 'light') &&
    defaults.some((definition) => definition.scheme === 'dark');
  const lastDefault = defaults[defaults.length - 1];
  const cards: ExpectedCard[] = [];
  for (const definition of registry) {
    cards.push({
      choice: definition.themeId === 'default' ? definition.key : definition.themeId,
      label: definition.label,
      caption: definition.caption,
    });
    if (hasSystem && definition === lastDefault) {
      cards.push({ choice: 'system', label: SYSTEM_OPTION_LABEL, caption: SYSTEM_OPTION_CAPTION });
    }
  }
  return cards;
}

afterEach(() => {
  cleanup();
});

describe('ThemePanel properties', () => {
  // Feature: theme-system-and-motion-redesign, Property 8: 面板由注册表驱动
  // For any registry content and ThemeState, ThemePanel renders exactly one radio per option in
  // registry order, and exactly one is checked and it corresponds to choiceOf(state).
  // **Validates: Requirements 1.10, 3.2, 3.5, 4.3**
  it('Property 8: renders one radio per registry option in order, with only choiceOf(state) checked', () => {
    fc.assert(
      fc.property(registryArb, themeStateArb, (registry, state) => {
        try {
          const options = deriveThemeOptions(registry);
          const selected = choiceOf(state);
          const expected = expectedCards(registry);

          const { container } = render(
            <ThemePanel open selectedChoice={selected} options={options} onSelect={noop} onClose={noop} />,
          );

          // 面板内的 radio 全部位于 radiogroup 中，数量与顺序与注册表一致。
          const allRadios = Array.from(container.querySelectorAll('[role="radio"]'));
          const group = within(container).getByRole('radiogroup', { name: '主题' });
          const radios = within(group).queryAllByRole('radio');
          expect(radios).toHaveLength(allRadios.length);
          expect(radios.map((radio) => radio.getAttribute('data-choice'))).toEqual(
            expected.map((card) => card.choice),
          );
          expect(
            radios.map((radio) => ({
              label: radio.querySelector('.theme-card-label')?.textContent,
              caption: radio.querySelector('.theme-card-caption')?.textContent,
            })),
          ).toEqual(expected.map(({ label, caption }) => ({ label, caption })));

          // 选中状态：choiceOf(state) 在选项中时恰有一项选中且就是它；否则没有选中项。
          const checked = radios.filter((radio) => radio.getAttribute('aria-checked') === 'true');
          const unchecked = radios.filter((radio) => radio.getAttribute('aria-checked') === 'false');
          expect(checked.length + unchecked.length).toBe(radios.length);
          if (expected.some((card) => card.choice === selected)) {
            expect(checked).toHaveLength(1);
            expect(checked[0]?.getAttribute('data-choice')).toBe(selected);
          } else {
            expect(checked).toHaveLength(0);
          }
        } finally {
          cleanup();
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
