import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isPaletteToken,
  parseThemeBlocks,
  referencedVars,
  resolveToken,
  stripCssComments,
} from './tokenParser';

/**
 * Token completeness (需求 1.2、1.4).
 * **Validates: Requirements 1.2, 1.4**
 */

const TOKENS_CSS = readFileSync(resolve(__dirname, 'tokens.css'), 'utf8');
const THEME_KEYS = ['light', 'dark', 'kiroween'] as const;

describe('tokenParser', () => {
  it('maps bare :root to light, reads multi-line values and ignores comments', () => {
    const blocks = parseThemeBlocks(`
      /* --ignored: #123; */
      :root,
      :root[data-theme-key='light'] {
        color-scheme: light;
        --p-a: #111111;
        --grad: linear-gradient(
          135deg, var(--p-a), var(--p-a)
        );
      }
      :root[data-theme-key="dark"] { --p-a: #222222; --grad: var(--p-a) }
      .other { --not-a-theme: 1px; }
    `);
    expect(Object.keys(blocks).sort()).toEqual(['dark', 'light']);
    expect([...blocks.light.keys()]).toEqual(['--p-a', '--grad']);
    expect(blocks.light.get('--grad')).toBe('linear-gradient( 135deg, var(--p-a), var(--p-a) )');
    expect(blocks.dark.get('--grad')).toBe('var(--p-a)');
  });

  it('resolves var() chains and rejects undefined references', () => {
    const block = new Map([
      ['--p-a', '#111111'],
      ['--b', 'var(--p-a)'],
      ['--c', 'color-mix(in srgb, var(--b) 20%, transparent)'],
      ['--broken', 'var(--missing)'],
    ]);
    expect(resolveToken(block, '--c')).toBe('color-mix(in srgb, #111111 20%, transparent)');
    expect(() => resolveToken(block, '--broken')).toThrow('--missing');
  });

  it('keeps line numbers when stripping comments', () => {
    const css = 'a\n/* x\ny */\nb';
    expect(stripCssComments(css).split('\n')).toHaveLength(4);
  });
});

describe('tokens.css completeness', () => {
  const blocks = parseThemeBlocks(TOKENS_CSS);

  it('declares exactly the light, dark and kiroween theme blocks', () => {
    expect(Object.keys(blocks).sort()).toEqual([...THEME_KEYS].sort());
  });

  it('declares the same Semantic_Token names in every theme block', () => {
    const semanticNames = (key: string) =>
      [...blocks[key].keys()].filter((name) => !isPaletteToken(name)).sort();
    const reference = semanticNames('light');
    expect(reference.length).toBeGreaterThan(0);
    for (const key of THEME_KEYS) {
      const names = semanticNames(key);
      const missing = reference.filter((name) => !names.includes(name));
      const extra = names.filter((name) => !reference.includes(name));
      expect({ theme: key, missing, extra }).toEqual({ theme: key, missing: [], extra: [] });
    }
  });

  it('defines every var(--…) referenced inside a block in that same block', () => {
    for (const key of THEME_KEYS) {
      const block = blocks[key];
      const undefinedRefs = [...block.entries()].flatMap(([name, value]) =>
        referencedVars(value)
          .filter((ref) => !block.has(ref))
          .map((ref) => `${name} -> ${ref}`),
      );
      expect({ theme: key, undefinedRefs }).toEqual({ theme: key, undefinedRefs: [] });
    }
  });

  it('lets Base_Palette tokens hold raw values only, never semantic references', () => {
    for (const key of THEME_KEYS) {
      const block = blocks[key];
      const offending = [...block.entries()]
        .filter(([name, value]) => isPaletteToken(name) && referencedVars(value).some((ref) => !isPaletteToken(ref)))
        .map(([name]) => name);
      expect({ theme: key, offending }).toEqual({ theme: key, offending: [] });
    }
  });
});
