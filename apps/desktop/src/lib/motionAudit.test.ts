import { resolve } from 'node:path';
import { readCssWithImports } from '../test/readCss';
import {
  classifyAnimatedProperty,
  extractAnimatedProperties,
  extractAnimationReferences,
  extractKeyframesNames,
} from './motionAudit';

/**
 * Regression guard for the motion property whitelist (需求 9.13).
 * **Validates: Requirements 9.13**
 */
const STYLES = resolve(__dirname, '../styles');
const SHEETS = ['app.css', 'motion.css', 'tokens.css', 'themePanel.css', 'themeTransition.css', 'decorations.css'];
const read = (name: string) => readCssWithImports(resolve(STYLES, name));

describe('extractAnimatedProperties', () => {
  it('reads transition comma lists, transition-property and keyframes declarations', () => {
    const css = `
      .a { transition: transform 140ms var(--ease), background-color var(--dur) ease-out; }
      .b { transition-property: opacity, clip-path !important; }
      /* .c { transition: width 1s; } */
      @keyframes k { from { opacity: 0; animation-timing-function: linear; } 50% { transform: scale(1); } }
      .d { transition: none !important; }
      .e { mask-image: url("data:image/svg+xml;a{b}"); transition: 1s ease; }
    `;
    const entries = extractAnimatedProperties(css).map((e) => [e.property, e.source, e.selector, e.keyframes ?? null]);
    expect(entries).toEqual([
      ['transform', 'transition', '.a', null],
      ['background-color', 'transition', '.a', null],
      ['opacity', 'transition', '.b', null],
      ['clip-path', 'transition', '.b', null],
      ['opacity', 'keyframes', 'from', 'k'],
      ['transform', 'keyframes', '50%', 'k'],
      ['all', 'transition', '.e', null],
    ]);
  });

  it('reports the declaration line', () => {
    const [entry] = extractAnimatedProperties('.a {\n  color: red;\n  transition: width 1s;\n}');
    expect(entry.line).toBe(3);
  });

  it('extracts animation references and keyframes names', () => {
    const css = '@keyframes spin { to { transform: rotate(1turn); } } .s { animation: spin 1s linear infinite; } .n { animation: none; }';
    expect(extractAnimationReferences(css).map((r) => r.name)).toEqual(['spin']);
    expect(extractKeyframesNames(css)).toEqual(['spin']);
  });
});

describe('classifyAnimatedProperty', () => {
  const t = (property: string, selector = '.x') =>
    classifyAnimatedProperty({ property, source: 'transition', selector, line: 1 }).allowed;
  const k = (property: string, keyframes = 'k') =>
    classifyAnimatedProperty({ property, source: 'keyframes', selector: 'from', keyframes, line: 1 }).allowed;

  it('rejects layout properties and `all`', () => {
    for (const p of ['width', 'height', 'top', 'left', 'right', 'bottom', 'margin', 'margin-top', 'padding', 'padding-left', 'all']) {
      expect(t(p)).toBe(false);
      expect(k(p)).toBe(false);
    }
  });

  it('allows compositor properties anywhere', () => {
    for (const p of ['transform', 'opacity', 'clip-path', 'mask', 'mask-size', '-webkit-mask', '-webkit-mask-position']) {
      expect(t(p)).toBe(true);
      expect(k(p)).toBe(true);
    }
  });

  it('scopes filter, colour and fallback-only properties', () => {
    expect(t('filter')).toBe(false);
    expect(k('filter')).toBe(false);
    expect(k('filter', 'theme-flicker')).toBe(true);
    expect(t('color')).toBe(true);
    expect(t('background-color')).toBe(true);
    expect(k('background-color')).toBe(false);
    expect(t('border-color')).toBe(false);
    expect(t('box-shadow')).toBe(false);
    expect(t('border-color', 'html.theme-xfade *')).toBe(true);
    expect(t('stroke', 'html.theme-xfade *::before')).toBe(true);
    expect(t('box-shadow', 'html.theme-xfade *')).toBe(false);
  });
});

describe('application stylesheets', () => {
  it('only animate whitelisted properties', () => {
    const violations = SHEETS.flatMap((sheet) =>
      extractAnimatedProperties(read(sheet)).flatMap((entry) => {
        const verdict = classifyAnimatedProperty(entry);
        return verdict.allowed ? [] : [`${sheet}:${entry.line} ${entry.selector} → ${verdict.reason}`];
      }),
    );
    expect(violations).toEqual([]);
  });

  it('only reference keyframes defined in the audited stylesheets', () => {
    const defined = new Set(SHEETS.flatMap((sheet) => extractKeyframesNames(read(sheet))));
    const missing = SHEETS.flatMap((sheet) =>
      extractAnimationReferences(read(sheet))
        .filter((ref) => !defined.has(ref.name) && !ref.name.startsWith('var('))
        .map((ref) => `${sheet}:${ref.line} ${ref.selector} → ${ref.name}`),
    );
    expect(missing).toEqual([]);
  });

  it('audits the stylesheet sample it is expected to see', () => {
    const all = SHEETS.flatMap((sheet) => extractAnimatedProperties(read(sheet)));
    expect(all.some((e) => e.source === 'keyframes')).toBe(true);
    expect(all.some((e) => e.source === 'transition')).toBe(true);
  });
});
