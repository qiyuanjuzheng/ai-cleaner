// Feature: theme-system-and-motion-redesign, Property 7: 对比度达标
import fs from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BUTTON_CONTRAST_PAIRS,
  CONTRAST_THEMES,
  STRICT_CONTRAST_THEMES,
  STRICT_SURFACE_CONTRAST_PAIRS,
  SURFACE_CONTRAST_PAIRS,
  TEXT_THRESHOLD,
  contrastRatio,
  parseThemeBlocks,
  resolveGradientStops,
  resolveOpaqueColor,
  toHex,
} from './contrast';

const NUM_RUNS = 300;

const tokensCss = fs.readFileSync(path.resolve(__dirname, '../styles/tokens.css'), 'utf8');
const blocks = parseThemeBlocks(tokensCss);

const hexArb = fc
  .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
  .map(([r, g, b]) => toHex({ r, g, b, a: 1 }));

/**
 * Feature: theme-system-and-motion-redesign, Property 7: 对比度达标（WCAG 公式本身）
 * **Validates: Requirements 2.3, 2.4**
 */
describe('Property 7: contrastRatio follows the WCAG definition', () => {
  it('is symmetric and stays within [1, 21]', () => {
    fc.assert(
      fc.property(hexArb, hexArb, (a, b) => {
        const ab = contrastRatio(a, b);
        expect(ab).toBeCloseTo(contrastRatio(b, a), 12);
        expect(ab).toBeGreaterThanOrEqual(1);
        expect(ab).toBeLessThanOrEqual(21 + 1e-9);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('is 1 for identical colors', () => {
    fc.assert(
      fc.property(hexArb, (a) => {
        expect(contrastRatio(a, a)).toBeCloseTo(1, 12);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('equals 21 for black on white and never exceeds it', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 10);
    fc.assert(
      fc.property(hexArb, hexArb, (a, b) => {
        expect(contrastRatio(a, b)).toBeLessThanOrEqual(contrastRatio('#000000', '#ffffff') + 1e-9);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

/**
 * Feature: theme-system-and-motion-redesign, Property 7: 对比度达标
 * **Validates: Requirements 2.3, 2.4, 2.5, 2.6, 2.12, 6.4, 13.1**
 */
describe.each(CONTRAST_THEMES)('Property 7: declared contrast pairs — %s', (theme) => {
  const block = blocks[theme];

  it('has a parsed theme block', () => {
    expect(block, `missing [data-theme-key='${theme}'] in tokens.css`).toBeDefined();
  });

  it('every declared (foreground, background) pair meets its threshold', () => {
    fc.assert(
      fc.property(fc.constantFrom(...SURFACE_CONTRAST_PAIRS), ({ fg, bg, threshold }) => {
        const bgColor = resolveOpaqueColor(block, bg);
        const fgColor = resolveOpaqueColor(block, fg, bgColor);
        const ratio = contrastRatio(fgColor, bgColor);
        expect(
          ratio,
          `${theme} ${fg} ${toHex(fgColor)} on ${bg} ${toHex(bgColor)} = ${ratio.toFixed(2)} < ${threshold}`,
        ).toBeGreaterThanOrEqual(threshold);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('button gradients declare opaque stops', () => {
    fc.assert(
      fc.property(fc.constantFrom(...BUTTON_CONTRAST_PAIRS), fc.nat(), ({ on, gradient }, seed) => {
        const stops = resolveGradientStops(block, gradient);
        expect(stops.length).toBeGreaterThanOrEqual(2);
        const stop = stops[seed % stops.length];
        expect(stop.a, `${theme} ${gradient} stop must be opaque`).toBe(1);
        resolveOpaqueColor(block, on);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe.each(STRICT_CONTRAST_THEMES)('Property 7: strict contrast pairs — %s', (theme) => {
  const block = blocks[theme];

  it('every strict (foreground, background) pair meets its threshold', () => {
    fc.assert(
      fc.property(fc.constantFrom(...STRICT_SURFACE_CONTRAST_PAIRS), ({ fg, bg, threshold }) => {
        const bgColor = resolveOpaqueColor(block, bg);
        const fgColor = resolveOpaqueColor(block, fg, bgColor);
        const ratio = contrastRatio(fgColor, bgColor);
        expect(
          ratio,
          `${theme} ${fg} ${toHex(fgColor)} on ${bg} ${toHex(bgColor)} = ${ratio.toFixed(2)} < ${threshold}`,
        ).toBeGreaterThanOrEqual(threshold);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('button text meets 4.5 on any stop of its gradient', () => {
    fc.assert(
      fc.property(fc.constantFrom(...BUTTON_CONTRAST_PAIRS), fc.nat(), ({ on, gradient }, seed) => {
        const stops = resolveGradientStops(block, gradient);
        expect(stops.length).toBeGreaterThanOrEqual(2);
        const stop = stops[seed % stops.length];
        expect(stop.a, `${theme} ${gradient} stop must be opaque`).toBe(1);
        const onColor = resolveOpaqueColor(block, on);
        const ratio = contrastRatio(onColor, stop);
        expect(
          ratio,
          `${theme} ${on} ${toHex(onColor)} on ${gradient} stop ${toHex(stop)} = ${ratio.toFixed(2)}`,
        ).toBeGreaterThanOrEqual(TEXT_THRESHOLD);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
