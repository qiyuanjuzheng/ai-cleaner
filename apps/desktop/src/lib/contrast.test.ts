import fs from 'node:fs';
import path from 'node:path';
import {
  NON_TEXT_THRESHOLD,
  TEXT_THRESHOLD,
  compositeOver,
  contrastRatio,
  parseHex,
  parseThemeBlocks,
  resolveColor,
  resolveGradientStops,
  resolveOpaqueColor,
  toHex,
} from './contrast';

const tokensCss = fs.readFileSync(path.resolve(__dirname, '../styles/tokens.css'), 'utf8');
const blocks = parseThemeBlocks(tokensCss);

const THEMES = ['light', 'dark', 'kiroween'] as const;
const KIROWEEN_BRAND_VIOLET = '#9046ff';

/* ------------------------------------------------------------ 测试数据（design.md「Palettes and Contrast」） */

const BASE_SURFACES = ['--surface-0', '--surface-1', '--surface-2'];
const SELECTED_SURFACES = [
  '--surface-selected-recommended',
  '--surface-selected-review',
  '--surface-selected-risk',
];
const ALL_SURFACES = [...BASE_SURFACES, ...SELECTED_SURFACES];

const TEXT_TOKENS = [
  '--text-primary',
  '--text-secondary',
  '--text-tertiary',
  '--text-recommended',
  '--text-review',
  '--text-risk',
  '--text-excluded',
  '--text-link',
];
const CATEGORY_TOKENS = [
  '--cat-sessions',
  '--cat-cache',
  '--cat-temporary',
  '--cat-logs',
  '--cat-custom',
  '--cat-protectedData',
];
const FILL_TOKENS = ['--fill-recommended', '--fill-review', '--fill-risk'];
const CHART_TOKENS = ['--chart-1', '--chart-2', '--chart-3'];

interface Pair {
  fg: string;
  bg: string;
  threshold: number;
}

function cross(fgs: string[], bgs: string[], threshold: number): Pair[] {
  return fgs.flatMap((fg) => bgs.map((bg) => ({ fg, bg, threshold })));
}

/** Property 7 的组合：文本与分类色 4.5；填充、焦点环与图表 3.0。 */
const SURFACE_PAIRS: Pair[] = [
  ...cross([...TEXT_TOKENS, ...CATEGORY_TOKENS], ALL_SURFACES, TEXT_THRESHOLD),
  ...cross([...FILL_TOKENS, '--focus-ring'], ALL_SURFACES, NON_TEXT_THRESHOLD),
  ...cross(CHART_TOKENS, ['--surface-0', '--surface-1'], NON_TEXT_THRESHOLD),
];

/** 按钮文字与渐变每个色标 4.5（2.5）。 */
const BUTTON_PAIRS = [
  { on: '--brand-on', gradient: '--brand-gradient' },
  { on: '--danger-on', gradient: '--danger-gradient' },
];

/* ------------------------------------------------------------ WCAG 计算 */

describe('contrastRatio', () => {
  it('matches the WCAG reference values', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    // 常用参考：#767676 在白底上约 4.54:1
    expect(contrastRatio('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  it('is symmetric in its arguments', () => {
    expect(contrastRatio('#047857', '#f2f4f9')).toBeCloseTo(contrastRatio('#f2f4f9', '#047857'), 10);
  });

  it('expands three-digit hex', () => {
    expect(toHex(parseHex('#fa0'))).toBe('#ffaa00');
  });

  it('composites translucent colors over an opaque backdrop', () => {
    const half = { ...parseHex('#000000'), a: 0.5 };
    expect(toHex(compositeOver(half, parseHex('#ffffff')))).toBe('#808080');
  });
});

describe('tokens.css parsing', () => {
  it('finds all three theme blocks', () => {
    expect(Object.keys(blocks).sort()).toEqual([...THEMES].sort());
  });

  it('resolves var() chains to concrete hex', () => {
    expect(toHex(resolveColor(blocks.light, '--text-primary'))).toBe('#0f172a');
    expect(toHex(resolveColor(blocks.dark, '--surface-1'))).toBe('#1a1e29');
  });

  it('resolves color-mix with transparent to a translucent color', () => {
    const muted = resolveColor(blocks.light, '--surface-muted');
    expect(muted.a).toBeCloseTo(0.042, 5);
    expect(toHex(muted)).toBe('#0f172a');
  });

  it('extracts gradient stops', () => {
    expect(resolveGradientStops(blocks.kiroween, '--brand-gradient').map(toHex)).toEqual([
      '#7a2df5',
      KIROWEEN_BRAND_VIOLET,
    ]);
  });
});

/* ------------------------------------------------------------ Property 7：对比度达标 */

/**
 * Feature: theme-system-and-motion-redesign, Property 7: 对比度达标
 * **Validates: Requirements 2.3, 2.4, 2.5, 2.6, 2.7, 2.12, 6.4, 13.1**
 */
describe.each(THEMES)('Property 7 contrast — %s', (theme) => {
  const block = blocks[theme];

  it.each(SURFACE_PAIRS.map((p) => [p.fg, p.bg, p.threshold] as const))(
    '%s on %s ≥ %s',
    (fg, bg, threshold) => {
      const bgColor = resolveOpaqueColor(block, bg);
      const fgColor = resolveOpaqueColor(block, fg, bgColor);
      const ratio = contrastRatio(fgColor, bgColor);
      expect(
        ratio,
        `${theme} ${fg} ${toHex(fgColor)} on ${bg} ${toHex(bgColor)} = ${ratio.toFixed(2)}`,
      ).toBeGreaterThanOrEqual(threshold);
    },
  );

  it.each(BUTTON_PAIRS.map((p) => [p.on, p.gradient] as const))('%s on every stop of %s ≥ 4.5', (on, gradient) => {
    const onColor = resolveOpaqueColor(block, on);
    const stops = resolveGradientStops(block, gradient);
    expect(stops.length).toBeGreaterThanOrEqual(2);
    for (const stop of stops) {
      expect(stop.a).toBe(1);
      const ratio = contrastRatio(onColor, stop);
      expect(ratio, `${theme} ${on} on ${toHex(stop)} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
        TEXT_THRESHOLD,
      );
    }
  });
});

describe('Kiroween brand violet is fill-only (6.2, 6.4)', () => {
  const block = blocks.kiroween;

  it('is not the value of any --text-* token', () => {
    const textTokens = Object.keys(block).filter((name) => name.startsWith('--text-'));
    expect(textTokens.length).toBeGreaterThan(0);
    for (const name of textTokens) {
      expect(toHex(resolveColor(block, name)), name).not.toBe(KIROWEEN_BRAND_VIOLET);
    }
  });

  it('would fail the text threshold on the card surface, which is why it is fill-only', () => {
    const card = resolveOpaqueColor(block, '--surface-1');
    expect(contrastRatio(KIROWEEN_BRAND_VIOLET, card)).toBeLessThan(TEXT_THRESHOLD);
  });

  it('is used as a fill (brand gradient stop and --chart-1)', () => {
    expect(toHex(resolveColor(block, '--chart-1'))).toBe(KIROWEEN_BRAND_VIOLET);
    expect(resolveGradientStops(block, '--brand-gradient').map(toHex)).toContain(KIROWEEN_BRAND_VIOLET);
  });
});
