import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Guard against hard-coded colours in component sources (需求 1.8).
 * Components, views and App.tsx must use Semantic_Token references (`var(--…)`); only pure
 * white/black and black shadow rgba are allowed as literals.
 * **Validates: Requirements 1.8**
 */

const SRC = resolve(__dirname, '..');
const SCAN_ROOTS = ['components', 'views', 'hooks', 'App.tsx'];
const SOURCE_RE = /\.(ts|tsx|js|jsx|css)$/;
const TEST_RE = /\.test\.(ts|tsx)$/;

/** Hex literals and the start of rgb()/rgba() calls. `&#123;` HTML entities are not colours. */
const RAW_COLOR_RE = /(?<![&\w])#[0-9a-fA-F]{3,8}\b|\brgba?\([^)]*\)?/g;
const ALLOWED_HEX = new Set(['#fff', '#ffffff', '#000', '#000000']);
const BLACK_RGB_RE = /^rgba?\(\s*0\s*,\s*0\s*,\s*0\s*(?:,\s*[\d.]+%?\s*)?\)$|^rgba?\(\s*0\s+0\s+0\s*(?:\/\s*[\d.]+%?\s*)?\)$/i;

function isAllowedColorLiteral(literal: string): boolean {
  if (literal.startsWith('#')) return ALLOWED_HEX.has(literal.toLowerCase());
  return BLACK_RGB_RE.test(literal.trim());
}

/**
 * Blanks out `//` and `/* *\/` comments while keeping string contents and line breaks, so a
 * colour mentioned in a comment is ignored and reported line numbers stay accurate.
 */
function stripCodeComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = null;
      i += 1;
    } else if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
    } else if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end < 0 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else {
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      out += ch;
      i += 1;
    }
  }
  return out;
}

function findRawColors(source: string): { line: number; literal: string }[] {
  const violations: { line: number; literal: string }[] = [];
  stripCodeComments(source)
    .split('\n')
    .forEach((text, index) => {
      for (const match of text.matchAll(RAW_COLOR_RE)) {
        if (!isAllowedColorLiteral(match[0])) violations.push({ line: index + 1, literal: match[0] });
      }
    });
  return violations;
}

function collectFiles(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path).flatMap((entry) => collectFiles(join(path, entry)));
}

describe('findRawColors', () => {
  it('flags hex and rgb literals but allows white, black and black shadows', () => {
    const source = [
      "const a = '#3db8fa';",
      "const b = 'rgba(59, 130, 246, 0.2)';",
      "const ok = ['#fff', '#FFFFFF', '#000', 'rgba(0, 0, 0, 0.3)', 'rgb(0 0 0 / 40%)', 'transparent'];",
      "const c = `0 0 4px rgb(255,0,0)`;",
    ].join('\n');
    expect(findRawColors(source)).toEqual([
      { line: 1, literal: '#3db8fa' },
      { line: 2, literal: 'rgba(59, 130, 246, 0.2)' },
      { line: 4, literal: 'rgb(255,0,0)' },
    ]);
  });

  it('ignores comments and HTML entities but keeps URLs inside strings intact', () => {
    const source = [
      '// legacy colour #29cc99',
      '/* rgba(1, 2, 3, 0.5)',
      '   #abcdef */',
      "const url = 'https://example.com'; const c = '#123456';",
      'const entity = "&#123;";',
    ].join('\n');
    expect(findRawColors(source)).toEqual([{ line: 4, literal: '#123456' }]);
  });
});

describe('component sources', () => {
  it('contain no hard-coded colour literals', () => {
    const files = SCAN_ROOTS.flatMap((root) => collectFiles(join(SRC, root))).filter(
      (file) => SOURCE_RE.test(file) && !TEST_RE.test(file),
    );
    expect(files.length).toBeGreaterThan(0);
    const violations = files.flatMap((file) => {
      const name = relative(SRC, file);
      return findRawColors(readFileSync(file, 'utf8')).map(
        ({ line, literal }) => `src/${name}:${line} ${literal}`,
      );
    });
    expect(violations).toEqual([]);
  });
});
