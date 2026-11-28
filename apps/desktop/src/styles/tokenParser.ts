/**
 * Small parser for `styles/tokens.css` (需求 1.2、1.4).
 *
 * Splits the stylesheet into theme blocks keyed by `data-theme-key` and returns every custom
 * property declared in each block. A bare `:root` selector maps to `light`, matching the
 * `:root, :root[data-theme-key='light']` default block. Shared by the token completeness test
 * and the contrast test, so it has no DOM or Node dependencies.
 */

export type ThemeBlocks = Record<string, Map<string, string>>;

/** Replaces block comments with spaces, keeping newlines so offsets and line numbers survive. */
export function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
}

const THEME_KEY_RE = /\[\s*data-theme-key\s*=\s*(['"]?)([\w-]+)\1\s*\]/g;

function themeKeysForSelector(selector: string): string[] {
  const keys = new Set<string>();
  for (const part of selector.split(',')) {
    const trimmed = part.trim();
    if (trimmed === ':root') {
      keys.add('light');
      continue;
    }
    for (const match of trimmed.matchAll(THEME_KEY_RE)) {
      keys.add(match[2]);
    }
  }
  return [...keys];
}

/** Splits a rule body on `;` that sit outside parentheses and quotes. */
function splitDeclarations(body: string): string[] {
  const declarations: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === quote && body[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ';' && depth === 0) {
      declarations.push(body.slice(start, i));
      start = i + 1;
    }
  }
  declarations.push(body.slice(start));
  return declarations;
}

/**
 * Parses top-level rules whose selector names a theme (`:root` or `[data-theme-key='…']`)
 * and returns their custom properties. Values are whitespace-normalised. Rules for the same
 * theme key are merged in source order, later declarations winning.
 */
export function parseThemeBlocks(css: string): ThemeBlocks {
  const source = stripCssComments(css);
  const blocks: ThemeBlocks = {};
  let depth = 0;
  let selectorStart = 0;
  let bodyStart = -1;
  let selector = '';
  let quote: string | null = null;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    // Braces inside quoted strings (e.g. `content: '}'`) are not rule delimiters.
    if (quote) {
      if (ch === quote && source[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      if (depth === 0) {
        selector = source.slice(selectorStart, i).trim();
        bodyStart = i + 1;
      }
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const keys = themeKeysForSelector(selector);
        if (keys.length > 0) {
          const body = source.slice(bodyStart, i);
          for (const declaration of splitDeclarations(body)) {
            const colon = declaration.indexOf(':');
            if (colon < 0) continue;
            const name = declaration.slice(0, colon).trim();
            if (!name.startsWith('--')) continue;
            const value = declaration.slice(colon + 1).replace(/\s+/g, ' ').trim();
            for (const key of keys) {
              (blocks[key] ??= new Map()).set(name, value);
            }
          }
        }
        selectorStart = i + 1;
      }
    }
  }
  return blocks;
}

/** True for Base_Palette names (`--p-*`). */
export function isPaletteToken(name: string): boolean {
  return name.startsWith('--p-');
}

/** Every custom property referenced through `var(--name…)` in a value. */
export function referencedVars(value: string): string[] {
  return [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]);
}

/**
 * Resolves `var()` references inside one theme block until no references remain.
 * Throws on cycles or undefined names so a broken token surfaces in tests.
 */
export function resolveToken(block: Map<string, string>, name: string, seen: string[] = []): string {
  if (seen.includes(name)) throw new Error(`Cyclic token reference: ${[...seen, name].join(' -> ')}`);
  const value = block.get(name);
  if (value === undefined) throw new Error(`Undefined token: ${name}`);
  return value.replace(/var\(\s*(--[\w-]+)\s*(?:,[^()]*)?\)/g, (_match, ref: string) =>
    resolveToken(block, ref, [...seen, name]),
  );
}
