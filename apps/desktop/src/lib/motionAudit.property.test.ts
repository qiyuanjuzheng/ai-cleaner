// Feature: theme-system-and-motion-redesign, Property 13: 动效属性白名单
import { resolve } from 'node:path';
import { readCssWithImports } from '../test/readCss';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { classifyAnimatedProperty, extractAnimatedProperties } from './motionAudit';

/**
 * For any `transition` / `animation` declaration and keyframe in the stylesheets, the animated
 * property is in the Motion_System whitelist.
 * **Validates: Requirements 9.13**
 */
const NUM_RUNS = 200;

// ---------- independent oracle ----------
const ALWAYS_OK = ['transform', 'opacity', 'clip-path', 'mask', '-webkit-mask', 'mask-image', '-webkit-mask-size'];
const LAYOUT = ['width', 'height', 'min-height', 'top', 'left', 'right', 'bottom', 'inset', 'margin', 'margin-top', 'padding', 'padding-left'];
const OTHER_BAD = ['box-shadow', 'letter-spacing', 'font-size'];
const COLOR_HOVER = ['color', 'background-color'];
const XFADE_ONLY = ['border-color', 'fill', 'stroke'];
const TRANSITION_PROPS = [...ALWAYS_OK, ...LAYOUT, ...OTHER_BAD, ...COLOR_HOVER, ...XFADE_ONLY, 'filter', 'all'];
const KEYFRAME_PROPS = [...ALWAYS_OK, ...LAYOUT, ...OTHER_BAD, ...COLOR_HOVER, ...XFADE_ONLY, 'filter'];

interface Expected {
  property: string;
  source: 'transition' | 'keyframes';
  allowed: boolean;
}

function oracleTransition(property: string, xfade: boolean): boolean {
  if (ALWAYS_OK.includes(property)) return true;
  if (COLOR_HOVER.includes(property)) return true;
  if (xfade && XFADE_ONLY.includes(property)) return true;
  return false;
}

function oracleKeyframe(property: string, flicker: boolean): boolean {
  if (ALWAYS_OK.includes(property)) return true;
  return property === 'filter' && flicker;
}

// ---------- generators ----------
interface Chunk {
  css: string;
  expected: Expected[];
}

const ident = fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/);
const duration = fc.constantFrom('140ms', '0.2s', 'var(--dur-hover)', '1s');
const easing = fc.constantFrom('', ' ease-out', ' linear', ' var(--ease-standard)', ' cubic-bezier(0.2, 0, 0, 1)', ' steps(4, end)');
const delay = fc.constantFrom('', ' 20ms', ' calc(var(--i) * 18ms)');
const important = fc.constantFrom('', ' !important');
const comment = fc.constantFrom(
  '',
  '/* transition: width 1s; */',
  '/* @keyframes bad { from { height: 0 } } */',
  '/* } { ; */',
);

const selectorArb = fc.record({ base: ident, xfade: fc.boolean(), hover: fc.boolean() }).map(({ base, xfade, hover }) => ({
  text: `${xfade ? 'html.theme-xfade ' : ''}.${base}${hover ? ':hover' : ''}`,
  xfade,
}));

/** One `transition` item; `property: null` means omitted, which the audit reports as `all`. */
const transitionItem = fc.record({
  property: fc.option(fc.constantFrom(...TRANSITION_PROPS), { nil: null, freq: 8 }),
  duration,
  easing,
  delay,
});

const transitionRule: fc.Arbitrary<Chunk> = fc
  .record({
    selector: selectorArb,
    shorthand: fc.boolean(),
    items: fc.array(transitionItem, { minLength: 1, maxLength: 4 }),
    important,
    pre: comment,
    noise: fc.constantFrom('', 'width: 100px;', 'padding: 4px 8px;', 'mask-image: url("data:x;a{b}");', 'background: url(a;b);'),
  })
  .map(({ selector, shorthand, items, important: imp, pre, noise }) => {
    const expected: Expected[] = [];
    let value: string;
    if (shorthand) {
      value = items
        .map((it) => {
          const property = it.property ?? 'all';
          expected.push({ property, source: 'transition', allowed: oracleTransition(property, selector.xfade) });
          return `${it.property ? `${it.property} ` : ''}${it.duration}${it.easing}${it.delay}`;
        })
        .join(', ');
    } else {
      value = items
        .map((it) => {
          const property = it.property ?? 'opacity';
          expected.push({ property, source: 'transition', allowed: oracleTransition(property, selector.xfade) });
          return property;
        })
        .join(', ');
    }
    const decl = `${shorthand ? 'transition' : 'transition-property'}: ${value}${imp};`;
    return { css: `${pre}\n${selector.text} {\n  ${noise}\n  ${decl}\n}\n`, expected };
  });

const keyframeValue = (property: string) =>
  property.includes('mask') ? 'url("data:image/svg+xml;a{b}")' : property === 'filter' ? 'brightness(1.4)' : '0';

const keyframesRule: fc.Arbitrary<Chunk> = fc
  .record({
    name: ident,
    flicker: fc.boolean(),
    webkit: fc.boolean(),
    steps: fc.array(
      fc.record({
        step: fc.constantFrom('from', 'to', '0%', '50%', '0%, 100%', '33.3%'),
        props: fc.array(fc.constantFrom(...KEYFRAME_PROPS), { minLength: 1, maxLength: 3 }),
        timing: fc.boolean(),
      }),
      { minLength: 1, maxLength: 4 },
    ),
    pre: comment,
  })
  .map(({ name, flicker, webkit, steps, pre }) => {
    const fullName = flicker ? `theme-flicker-${name}` : `k-${name}`;
    const expected: Expected[] = [];
    const body = steps
      .map(({ step, props, timing }) => {
        const decls = props.map((p) => {
          expected.push({ property: p, source: 'keyframes', allowed: oracleKeyframe(p, flicker) });
          return `${p}: ${keyframeValue(p)};`;
        });
        if (timing) decls.push('animation-timing-function: linear;');
        return `  ${step} { ${decls.join(' ')} }`;
      })
      .join('\n');
    return { css: `${pre}\n@${webkit ? '-webkit-' : ''}keyframes ${fullName} {\n${body}\n}\n`, expected };
  });

/** Rules that animate nothing: animation references, plain layout declarations. */
const noiseRule: fc.Arbitrary<Chunk> = fc
  .record({ name: ident, pre: comment })
  .map(({ name, pre }) => ({
    css: `${pre}\n.${name} { animation: k-${name} 1s ease infinite; height: 5px; margin: 0 auto; transition: none; }\n`,
    expected: [],
  }));

const chunk = fc.oneof(transitionRule, keyframesRule, noiseRule);

/** Optionally wraps a chunk in an at-rule block. */
const wrapped: fc.Arbitrary<Chunk> = fc
  .record({ c: chunk, wrap: fc.constantFrom('', '@media (prefers-reduced-motion: reduce)', '@supports (mask-image: url(x))') })
  .map(({ c, wrap }) => (wrap ? { css: `${wrap} {\n${c.css}}\n`, expected: c.expected } : c));

const stylesheet = fc.array(wrapped, { minLength: 1, maxLength: 6 }).map((chunks) => ({
  css: chunks.map((c) => c.css).join('\n'),
  expected: chunks.flatMap((c) => c.expected),
}));

describe('Property 13: 动效属性白名单', () => {
  it('extractor and classifier agree with the generated ground truth', () => {
    fc.assert(
      fc.property(stylesheet, ({ css, expected }) => {
        const entries = extractAnimatedProperties(css);
        // Complete and sound: exactly the generated animated properties, in order.
        expect(entries.map((e) => [e.property, e.source])).toEqual(expected.map((e) => [e.property, e.source]));
        // Per-entry verdict matches the oracle.
        expect(entries.map((e) => classifyAnimatedProperty(e).allowed)).toEqual(expected.map((e) => e.allowed));
        // A violation is flagged exactly when a forbidden property is animated.
        const flagged = entries.some((e) => !classifyAnimatedProperty(e).allowed);
        expect(flagged).toBe(expected.some((e) => !e.allowed));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('every property animated by the real stylesheets is whitelisted', () => {
    const styles = resolve(__dirname, '../styles');
    const sheets = ['app.css', 'motion.css', 'tokens.css', 'themePanel.css', 'themeTransition.css', 'decorations.css'];
    const entries = sheets.flatMap((name) =>
      extractAnimatedProperties(readCssWithImports(resolve(styles, name))).map((e) => ({ name, e })),
    );
    expect(entries.length).toBeGreaterThan(0);
    fc.assert(
      fc.property(fc.constantFrom(...entries), ({ name, e }) => {
        const verdict = classifyAnimatedProperty(e);
        expect(verdict, `${name}:${e.line} ${e.selector} → ${e.property}`).toEqual({ allowed: true });
      }),
      { numRuns: Math.max(NUM_RUNS, entries.length * 2) },
    );
    // Exhaustive check alongside the sampled one so no entry is skipped.
    const bad = entries.filter(({ e }) => !classifyAnimatedProperty(e).allowed);
    expect(bad.map(({ name, e }) => `${name}:${e.line} ${e.property}`)).toEqual([]);
  });
});
