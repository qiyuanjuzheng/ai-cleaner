import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '..');

function walkFiles(dir: string, predicate: (filePath: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function iterJsxButtonTags(source: string): Array<{ line: number; tag: string }> {
  const results: Array<{ line: number; tag: string }> = [];
  const re = /<button\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const start = match.index;
    let i = start + '<button'.length;
    let depth = 0;
    let quote: string | null = null;
    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1);
      } else if (ch === '>' && depth === 0) {
        const line = source.slice(0, start).split('\n').length;
        results.push({ line, tag: source.slice(start, i + 1) });
        re.lastIndex = i + 1;
        break;
      }
      i += 1;
    }
  }
  return results;
}

/**
 * Intentional non-styled semantic/structural marker classes (SVG geometry hooks, chart
 * test hooks, or passive state modifiers without dedicated CSS rules).
 * Keep this list minimal — every styled element must reference a real CSS rule.
 */
const NON_CSS_CLASS_ALLOWLIST = new Set([
  'is-loading',
  'is-idle',
  'kw-bat-wing',
  'kw-bat-body',
  'ready-hero-stage',
  'theme-trigger-label',
  'history-chart-area',
  'history-chart-line',
  'inventory-cleanup-select',
]);

describe('CSS static integrity guard', () => {
  const cssFiles = walkFiles(SRC, (p) => p.endsWith('.css'));
  const tsxFiles = walkFiles(
    SRC,
    (p) => p.endsWith('.tsx') && !p.endsWith('.test.tsx')
  );
  const codeFiles = walkFiles(
    SRC,
    (p) => (p.endsWith('.ts') || p.endsWith('.tsx')) && !p.endsWith('.test.ts') && !p.endsWith('.test.tsx')
  );

  const cssContents = cssFiles.map((file) => ({
    file,
    rel: relative(SRC, file).replace(/\\/g, '/'),
    raw: readFileSync(file, 'utf8'),
  }));

  const definedVars = new Set<string>();
  const definedClasses = new Set<string>();
  for (const { raw } of cssContents) {
    const clean = stripCssComments(raw);
    for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedVars.add(m[1]);
    }
    for (const m of clean.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
      definedClasses.add(m[1]);
    }
  }

  const allCode = codeFiles.map((f) => readFileSync(f, 'utf8')).join('\n');

  it('has zero undefined CSS custom properties (var(--...)) across all stylesheets', () => {
    const violations: string[] = [];
    for (const { rel, raw } of cssContents) {
      const clean = stripCssComments(raw);
      for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
        const name = m[1];
        if (!definedVars.has(name) && !allCode.includes(name)) {
          const line = clean.slice(0, m.index).split('\n').length;
          violations.push(`${rel}:${line} uses undefined ${name}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has zero undefined static className tokens in React components and views', () => {
    const violations: string[] = [];
    for (const file of tsxFiles) {
      const rel = relative(SRC, file).replace(/\\/g, '/');
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(/\bclassName\s*=\s*"([^"]+)"/g)) {
        const line = source.slice(0, m.index).split('\n').length;
        for (const token of m[1].trim().split(/\s+/)) {
          if (!token) continue;
          if (!definedClasses.has(token) && !NON_CSS_CLASS_ALLOWLIST.has(token)) {
            violations.push(`${rel}:${line} references undefined .${token}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('gives every <button> an explicit className (no bare unstyled or inline-only buttons)', () => {
    const violations: string[] = [];
    for (const file of tsxFiles) {
      const rel = relative(SRC, file).replace(/\\/g, '/');
      const source = readFileSync(file, 'utf8');
      for (const { line, tag } of iterJsxButtonTags(source)) {
        if (!/\bclassName\s*=/.test(tag)) {
          violations.push(`${rel}:${line} <button> is missing className`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('resets native button appearance and sets padding: 0 on fixed small icon/checkbox buttons for Windows WebView2', () => {
    const baseCss = readFileSync(resolve(__dirname, 'app/base.css'), 'utf8');
    const buttonRule = baseCss.match(/\bbutton\s*\{[^}]*\}/)?.[0] ?? '';
    expect(buttonRule).toMatch(/appearance:\s*none/);

    const smallButtonsToGuard = [
      { file: 'app/item-list.css', selector: '.check-btn' },
      { file: 'app/item-list.css', selector: '.row-action-btn' },
      { file: 'app/item-list.css', selector: '.project-group-collapse-btn' },
      { file: 'app/item-list.css', selector: '.project-group-exclude-btn' },
      { file: 'app/item-list.css', selector: '.project-header-reveal-btn' },
      { file: '../views/DevCacheView.css', selector: '.devcache-icon-btn' },
      { file: '../components/ToastNotice.css', selector: '.toast-notice-close' },
      { file: 'app/toolbar-and-controls.css', selector: '.search-box-clear' },
    ];

    for (const { file, selector } of smallButtonsToGuard) {
      const css = readFileSync(resolve(__dirname, file), 'utf8').replace(/\r\n/g, '\n');
      const start = css.indexOf(`${selector} {`);
      expect(start, `missing ${selector} in ${file}`).toBeGreaterThanOrEqual(0);
      const body = css.slice(start, css.indexOf('}', start));
      expect(body, `${selector} in ${file} must declare padding: 0`).toMatch(/\bpadding:\s*0\b/);
    }
  });
});
