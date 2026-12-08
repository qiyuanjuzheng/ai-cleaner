import fs from 'node:fs';
import path from 'node:path';
import {
  BUTTON_CONTRAST_PAIRS,
  CONTRAST_THEMES,
  STRICT_CONTRAST_THEMES,
  STRICT_SURFACE_CONTRAST_PAIRS,
  SURFACE_CONTRAST_PAIRS,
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

const KIROWEEN_BRAND_VIOLET = '#9046ff';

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
    expect(Object.keys(blocks).sort()).toEqual([...CONTRAST_THEMES].sort());
  });

  it('resolves var() chains to concrete hex', () => {
    expect(toHex(resolveColor(blocks.light, '--text-primary'))).toBe('#0f172a');
    expect(toHex(resolveColor(blocks.dark, '--surface-0'))).toBe('#0e1016');
    const darkCard = resolveColor(blocks.dark, '--surface-1');
    expect(toHex(darkCard)).toBe('#1b1e27');
    expect(darkCard.a).toBeCloseTo(0.78, 5);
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
describe.each(CONTRAST_THEMES)('Property 7 contrast — %s', (theme) => {
  const block = blocks[theme];

  it.each(SURFACE_CONTRAST_PAIRS.map((p) => [p.fg, p.bg, p.threshold] as const))(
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

  it.each(BUTTON_CONTRAST_PAIRS.map((p) => [p.on, p.gradient] as const))(
    '%s defines opaque gradient stops on %s',
    (on, gradient) => {
      resolveOpaqueColor(block, on);
      const stops = resolveGradientStops(block, gradient);
      expect(stops.length).toBeGreaterThanOrEqual(2);
      for (const stop of stops) {
        expect(stop.a).toBe(1);
      }
    },
  );

  it('--review-on on every stop of --review-gradient ≥ 4.5', () => {
    const onColor = resolveOpaqueColor(block, '--review-on');
    const stops = resolveGradientStops(block, '--review-gradient');
    expect(stops.length).toBeGreaterThanOrEqual(2);
    for (const stop of stops) {
      expect(stop.a).toBe(1);
      const ratio = contrastRatio(onColor, stop);
      expect(ratio, `${theme} --review-on on ${toHex(stop)} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
        TEXT_THRESHOLD,
      );
    }
  });
});

describe.each(STRICT_CONTRAST_THEMES)('Property 7 strict contrast — %s', (theme) => {
  const block = blocks[theme];

  it.each(STRICT_SURFACE_CONTRAST_PAIRS.map((p) => [p.fg, p.bg, p.threshold] as const))(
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

  it.each(BUTTON_CONTRAST_PAIRS.map((p) => [p.on, p.gradient] as const))(
    '%s on every stop of %s ≥ 4.5',
    (on, gradient) => {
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
    },
  );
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
