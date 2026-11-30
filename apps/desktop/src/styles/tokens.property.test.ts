import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPaletteToken, parseThemeBlocks, resolveToken } from './tokenParser';

const NUM_RUNS = 200;
const TOKENS_CSS = readFileSync(resolve(__dirname, 'tokens.css'), 'utf8');
const BLOCKS = parseThemeBlocks(TOKENS_CSS);
const THEME_KEYS = Object.keys(BLOCKS);

const semanticNames = (block: Map<string, string>): string[] =>
  [...block.keys()].filter((name) => !isPaletteToken(name)).sort();

describe('tokens.css properties', () => {
  // Feature: theme-system-and-motion-redesign, Property 6: 令牌完整性
  // For any pair of theme blocks in tokens.css, the declared Semantic_Token name sets are equal,
  // and every Semantic_Token resolves to a value without var() in both blocks.
  // **Validates: Requirements 1.2, 1.4**
  it('Property 6: every pair of theme blocks declares and resolves the same Semantic_Tokens', () => {
    expect([...THEME_KEYS].sort()).toEqual(['dark', 'kiroween', 'light']);

    fc.assert(
      fc.property(fc.constantFrom(...THEME_KEYS), fc.constantFrom(...THEME_KEYS), (keyA, keyB) => {
        const blockA = BLOCKS[keyA];
        const blockB = BLOCKS[keyB];
        const namesA = semanticNames(blockA);
        expect(namesA.length).toBeGreaterThan(0);
        expect(semanticNames(blockB)).toEqual(namesA);

        for (const name of namesA) {
          for (const block of [blockA, blockB]) {
            let resolved = '';
            expect(() => {
              resolved = resolveToken(block, name);
            }).not.toThrow();
            expect(resolved).not.toMatch(/var\(/);
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Parser robustness: generated stylesheets round-trip through parseThemeBlocks.
// ---------------------------------------------------------------------------

const ident = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/);
const tokenName = ident.map((name) => `--${name}`);
const themeKey = fc.oneof(fc.constantFrom('light', 'dark', 'kiroween'), ident);

/** Whitespace that may appear between any two CSS tokens (never empty). */
const gap = fc
  .array(fc.constantFrom(' ', '  ', '\n', '\t', '\n  '), { minLength: 1, maxLength: 3 })
  .map((parts) => parts.join(''));

/** Comment bodies deliberately contain CSS syntax that must be ignored. */
const comment = fc
  .constantFrom('', ' note ', ' --fake: #fff; ', ' } ', ' { ', ' a;b ', " [data-theme-key='ghost'] { --x: 1 } ")
  .map((body) => `/*${body}*/`);

/** Optional padding: whitespace, optionally followed by a comment and more whitespace. */
const pad = fc.oneof(
  fc.constant(''),
  gap,
  fc.tuple(gap, comment, gap).map((parts) => parts.join('')),
);

/** One whitespace-free value atom. */
const atom = fc.oneof(
  fc.stringMatching(/^#[0-9a-f]{6}$/),
  fc.integer({ min: 0, max: 999 }).map((n) => `${n}px`),
  fc.constantFrom('transparent', 'inherit', '0', '1.5', '-2px', 'none'),
  tokenName.map((name) => `var(${name})`),
  tokenName.map((name) => `var(${name},#000)`),
  fc.constantFrom('rgba(0,0,0,0.5)', 'cubic-bezier(0.2,0,0,1)', 'color-mix(in_srgb,red,blue)'),
  fc.constantFrom('"a;b"', "'x:y'", '"a,b"', '"{"', "'}'", 'url("data:a;b")'),
);

/** A value is 1–4 atoms; the source joins them with arbitrary whitespace or comments. */
const value = fc.array(atom, { minLength: 1, maxLength: 4 });

interface GeneratedDecl {
  name: string;
  atoms: string[];
}

interface GeneratedBlock {
  key: string;
  selectorStyle: number;
  decls: GeneratedDecl[];
  noise: string[];
  trailingSemicolon: boolean;
}

const block: fc.Arbitrary<GeneratedBlock> = fc.record({
  key: themeKey,
  selectorStyle: fc.integer({ min: 0, max: 3 }),
  decls: fc.array(fc.record({ name: tokenName, atoms: value }), { minLength: 1, maxLength: 6 }),
  noise: fc.array(fc.constantFrom('color-scheme: dark', 'color: red', 'transition: none'), { maxLength: 2 }),
  trailingSemicolon: fc.boolean(),
});

function selectorFor(key: string, style: number): string {
  switch (style) {
    case 0:
      return `:root[data-theme-key='${key}']`;
    case 1:
      return `:root[data-theme-key="${key}"]`;
    case 2:
      return `[data-theme-key=${key}]`;
    default:
      return `:root[ data-theme-key = '${key}' ]`;
  }
}

interface Rendered {
  css: string;
  expected: Record<string, Map<string, string>>;
}

function renderStylesheet(blocks: GeneratedBlock[], pads: string[], includeBareRoot: boolean): Rendered {
  let padIndex = 0;
  const nextPad = () => pads[padIndex++ % pads.length];
  const expected: Record<string, Map<string, string>> = {};
  const parts: string[] = [nextPad()];

  for (const generated of blocks) {
    const selector =
      includeBareRoot && generated.key === 'light'
        ? `:root,${nextPad()}${selectorFor('light', generated.selectorStyle)}`
        : selectorFor(generated.key, generated.selectorStyle);
    const declarations = [
      ...generated.noise,
      ...generated.decls.map(({ name, atoms }) => `${name}${nextPad()}:${nextPad()}${atoms.join(` ${nextPad()}`)}`),
    ].map((decl) => `${nextPad()}${decl}${nextPad()}`);
    const body = declarations.join(';') + (generated.trailingSemicolon ? ';' : '');
    parts.push(`${selector}${nextPad()}{${body}}${nextPad()}`);

    const map = (expected[generated.key] ??= new Map());
    for (const { name, atoms } of generated.decls) map.set(name, atoms.join(' '));
  }

  // A non-theme rule and an at-rule wrapping a theme selector must both be ignored.
  parts.push(`.other${nextPad()}{ --not-a-theme: 1px; }${nextPad()}`);
  parts.push(`@media (prefers-color-scheme: dark) { :root[data-theme-key='nested'] { --nested: 1; } }`);
  return { css: parts.join(''), expected };
}

describe('parseThemeBlocks properties', () => {
  // Feature: theme-system-and-motion-redesign, Property 6: 令牌完整性
  // Parser robustness backing Property 6: for any stylesheet made of theme blocks with random
  // token names, values, comments and whitespace, parseThemeBlocks recovers exactly the
  // generated name → value maps (later declarations win, non-theme rules ignored).
  // **Validates: Requirements 1.2, 1.4**
  it('Property 6: recovers exactly the generated theme blocks', () => {
    fc.assert(
      fc.property(
        fc.array(block, { minLength: 1, maxLength: 4 }),
        fc.array(pad, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        (blocks, pads, includeBareRoot) => {
          const { css, expected } = renderStylesheet(blocks, pads, includeBareRoot);
          const parsed = parseThemeBlocks(css);
          expect(Object.keys(parsed).sort()).toEqual(Object.keys(expected).sort());
          for (const key of Object.keys(expected)) {
            expect([...parsed[key].entries()]).toEqual([...expected[key].entries()]);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  }, 20_000);
});
