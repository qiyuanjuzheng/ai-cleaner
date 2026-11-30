/**
 * Motion property audit (需求 9.13).
 *
 * Extracts every property a stylesheet animates: the properties named by `transition` /
 * `transition-property` (comma lists; an omitted property or `all` is reported as `all`), and
 * every declaration inside `@keyframes` blocks. `classifyAnimatedProperty` checks one entry
 * against the Motion_System whitelist. Pure string processing, no DOM or Node dependencies, so the
 * regression test (task 9.9) and the property test (task 9.10) share it.
 */
import { stripCssComments } from '../styles/tokenParser';

export type AnimatedSource = 'transition' | 'keyframes';

export interface AnimatedProperty {
  /** Lower-cased property name, e.g. `transform`, `background-color`, `all`. */
  property: string;
  source: AnimatedSource;
  /** Enclosing rule prelude: the selector for transitions, the keyframe step (`from`, `50%`) for keyframes. */
  selector: string;
  /** Keyframes name, only for `source === 'keyframes'`. */
  keyframes?: string;
  /** 1-based line of the declaration. */
  line: number;
}

export interface AnimationReference {
  name: string;
  selector: string;
  line: number;
}

interface Declaration {
  property: string;
  value: string;
  /** Preludes of the enclosing blocks, outermost first. */
  stack: string[];
  line: number;
}

/** Walks the stylesheet and yields every declaration with its enclosing block preludes. */
function parseDeclarations(css: string): Declaration[] {
  const source = stripCssComments(css);
  const declarations: Declaration[] = [];
  const stack: string[] = [];
  let buffer = '';
  let quote: string | null = null;
  let parens = 0;
  let line = 1;
  /** Line of the first non-whitespace character in `buffer`. */
  let bufferLine = 0;

  const flushDeclaration = () => {
    const text = buffer.trim();
    const declLine = bufferLine;
    buffer = '';
    bufferLine = 0;
    if (!text) return;
    const colon = text.indexOf(':');
    if (colon <= 0) return;
    declarations.push({
      property: text.slice(0, colon).trim().toLowerCase(),
      value: text.slice(colon + 1).trim(),
      stack: [...stack],
      line: declLine,
    });
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (bufferLine === 0 && !/\s/.test(ch)) bufferLine = line;
    if (ch === '\n') line += 1;
    if (quote) {
      if (ch === '\\') {
        buffer += ch + (source[i + 1] ?? '');
        if (source[i + 1] === '\n') line += 1;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      buffer += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buffer += ch;
      continue;
    }
    if (ch === '(') parens += 1;
    if (ch === ')') parens = Math.max(0, parens - 1);
    if (parens === 0 && ch === '{') {
      stack.push(buffer.trim().replace(/\s+/g, ' '));
      buffer = '';
      bufferLine = 0;
      continue;
    }
    if (parens === 0 && ch === ';') {
      flushDeclaration();
      continue;
    }
    if (parens === 0 && ch === '}') {
      flushDeclaration();
      stack.pop();
      continue;
    }
    buffer += ch;
  }
  return declarations;
}

/** Splits on commas outside parentheses. */
function splitTopLevel(value: string, separator: ',' | ' '): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    const isSeparator = separator === ' ' ? /\s/.test(ch) : ch === separator;
    if (depth === 0 && isSeparator) {
      if (current.trim()) parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const EASING_KEYWORDS = new Set(['ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']);
const TIME_RE = /^[+-]?(\d+\.?\d*|\.\d+)(ms|s)$/i;
const CSS_WIDE = new Set(['initial', 'inherit', 'unset', 'revert', 'revert-layer']);

function stripImportant(value: string): string {
  return value.replace(/!\s*important\s*$/i, '').trim();
}

function keyframesName(stack: string[]): string | null {
  for (const prelude of stack) {
    const match = /^@(?:-webkit-)?keyframes\s+(\S+)/i.exec(prelude);
    if (match) return match[1].replace(/^['"]|['"]$/g, '');
  }
  return null;
}

/** Property named by one `transition` shorthand item; `all` when the item names none. */
function transitionItemProperty(item: string): string | null {
  const tokens = splitTopLevel(item, ' ');
  if (tokens.length === 1 && tokens[0].toLowerCase() === 'none') return null;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (token.includes('(')) continue; // var(), cubic-bezier(), steps()
    if (TIME_RE.test(token) || EASING_KEYWORDS.has(lower) || lower === 'allow-discrete' || lower === 'normal') continue;
    if (lower === 'none') return null;
    return lower;
  }
  return 'all';
}

/** Lists every property the stylesheet animates through transitions or keyframes. */
export function extractAnimatedProperties(css: string): AnimatedProperty[] {
  const result: AnimatedProperty[] = [];
  for (const decl of parseDeclarations(css)) {
    const frames = keyframesName(decl.stack);
    const selector = decl.stack[decl.stack.length - 1] ?? '';
    if (frames) {
      if (decl.property.startsWith('animation-')) continue; // per-step timing, not an animated property
      result.push({ property: decl.property, source: 'keyframes', selector, keyframes: frames, line: decl.line });
      continue;
    }
    if (decl.property !== 'transition' && decl.property !== 'transition-property') continue;
    const value = stripImportant(decl.value);
    if (CSS_WIDE.has(value.toLowerCase())) continue;
    for (const item of splitTopLevel(value, ',')) {
      const property =
        decl.property === 'transition' ? transitionItemProperty(item) : item.toLowerCase() === 'none' ? null : item.toLowerCase();
      if (property) result.push({ property, source: 'transition', selector, line: decl.line });
    }
  }
  return result;
}

const ANIMATION_KEYWORDS = new Set([
  ...EASING_KEYWORDS,
  'none', 'infinite', 'normal', 'reverse', 'alternate', 'alternate-reverse',
  'forwards', 'backwards', 'both', 'running', 'paused', ...CSS_WIDE,
]);

/** Lists the keyframes names referenced by `animation` / `animation-name` outside keyframes blocks. */
export function extractAnimationReferences(css: string): AnimationReference[] {
  const result: AnimationReference[] = [];
  for (const decl of parseDeclarations(css)) {
    if (keyframesName(decl.stack)) continue;
    if (decl.property !== 'animation' && decl.property !== 'animation-name') continue;
    const selector = decl.stack[decl.stack.length - 1] ?? '';
    for (const item of splitTopLevel(stripImportant(decl.value), ',')) {
      for (const token of splitTopLevel(item, ' ')) {
        const lower = token.toLowerCase();
        if (token.includes('(') || TIME_RE.test(token) || /^[\d.]+$/.test(token) || ANIMATION_KEYWORDS.has(lower)) continue;
        result.push({ name: token, selector, line: decl.line });
        break;
      }
    }
  }
  return result;
}

/** Keyframes names defined by the stylesheet. */
export function extractKeyframesNames(css: string): string[] {
  const names = new Set<string>();
  for (const match of stripCssComments(css).matchAll(/@(?:-webkit-)?keyframes\s+([^\s{]+)/gi)) {
    names.add(match[1].replace(/^['"]|['"]$/g, ''));
  }
  return [...names];
}

/** Layout properties that must never be animated (需求 9.13). */
export const FORBIDDEN_LAYOUT_PROPERTY_RE =
  /^(all|(min-|max-)?(width|height)|top|left|right|bottom|inset(-.+)?|margin(-.+)?|padding(-.+)?)$/;

const ALWAYS_ALLOWED_RE = /^(transform|opacity|clip-path|(-webkit-)?mask(-.+)?)$/;
const HOVER_COLOR = new Set(['color', 'background-color']);
/** The no-View-Transitions fallback cross-fade (需求 8.6) fades every colour-bearing property. */
const XFADE_COLOR = new Set(['color', 'background-color', 'border-color', 'fill', 'stroke']);

export type MotionVerdict = { allowed: true } | { allowed: false; reason: string };

/**
 * Whitelist: transform / opacity / clip-path / mask anywhere; filter only in a theme-flicker
 * keyframes; color / background-color only as transitions (hover feedback); the theme fallback
 * cross-fade (`.theme-xfade`) may also fade border-color / fill / stroke.
 */
export function classifyAnimatedProperty(entry: AnimatedProperty): MotionVerdict {
  const { property, source, selector, keyframes } = entry;
  if (FORBIDDEN_LAYOUT_PROPERTY_RE.test(property)) {
    return { allowed: false, reason: `layout property "${property}" must not be animated` };
  }
  if (ALWAYS_ALLOWED_RE.test(property)) return { allowed: true };
  if (property === 'filter' && source === 'keyframes' && /flicker/i.test(keyframes ?? '')) return { allowed: true };
  if (source === 'transition' && /\.theme-xfade\b/.test(selector) && XFADE_COLOR.has(property)) return { allowed: true };
  if (source === 'transition' && HOVER_COLOR.has(property)) return { allowed: true };
  return { allowed: false, reason: `"${property}" is not in the motion whitelist` };
}
