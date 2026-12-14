import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const IMPORT_RE = /^\s*@import\s+['"]([^'"]+)['"]\s*;\s*$/gm;

/**
 * Reads a CSS file and recursively inlines local relative `@import` statements
 * in declaration order so static CSS regression tests see the full bundled stylesheet.
 */
export function readCssWithImports(filePath: string, seen = new Set<string>()): string {
  const abs = resolve(filePath);
  if (seen.has(abs)) return '';
  seen.add(abs);
  const raw = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
  const dir = dirname(abs);
  return raw.replace(IMPORT_RE, (match, specifier: string) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return match;
    return readCssWithImports(resolve(dir, specifier), seen);
  });
}
