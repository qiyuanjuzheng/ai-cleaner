/*
 * WCAG 2.x 相对亮度与对比度计算，以及从 `styles/tokens.css` 解析主题块、把令牌解析为具体 sRGB 颜色
 * （需求 2.3、2.4、2.12、13.1；design.md「Palettes and Contrast」与 Property 7）。
 *
 * 解析只覆盖 tokens.css 实际使用的语法：`#rrggbb` / `#rgb` 十六进制、`var(--x)` 链、
 * `color-mix(in srgb, A p%, B)`（B 可为 `transparent`）与 `linear-gradient(...)` 的色标。
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  /** 0–1 */
  a: number;
}

export type ThemeBlocks = Record<string, Record<string, string>>;

/** 普通正文文本阈值（WCAG AA）。 */
export const TEXT_THRESHOLD = 4.5;
/** 图标、非文本 UI 与大号文本阈值。 */
export const NON_TEXT_THRESHOLD = 3;
/** 浅色/深色通透磨砂主题下，三级辅助文字与语义强调色的最低可读阈值。 */
export const LUMINOUS_ACCENT_THRESHOLD = 2.8;

export function parseHex(hex: string): Rgba {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`Not a hex color: ${hex}`);
  let digits = m[1];
  if (digits.length === 3) digits = digits.replace(/./g, (c) => c + c);
  const n = Number.parseInt(digits, 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff, a: 1 };
}

export function toHex({ r, g, b }: Rgba): string {
  const h = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 相对亮度，输入为不透明 sRGB 颜色。 */
export function relativeLuminance(color: Rgba | string): number {
  const c = typeof color === 'string' ? parseHex(color) : color;
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

/** WCAG 对比度，取值范围 1–21，与参数顺序无关。 */
export function contrastRatio(a: Rgba | string, b: Rgba | string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** 把半透明前景按 source-over 合成到不透明背景上。 */
export function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

/* ------------------------------------------------------------ tokens.css 解析 */

const THEME_KEY_RE = /\[data-theme-key='([a-z0-9-]+)'\]/g;

/**
 * 读取每个 `[data-theme-key='…']` 规则块中声明的自定义属性。
 * 返回 `{ themeKey: { '--name': '原始取值' } }`，取值已折叠空白。
 */
export function parseThemeBlocks(css: string): ThemeBlocks {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks: ThemeBlocks = {};
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let rule: RegExpExecArray | null;
  while ((rule = ruleRe.exec(stripped))) {
    const keys = [...rule[1].matchAll(THEME_KEY_RE)].map((m) => m[1]);
    if (keys.length === 0) continue;
    const decls: Record<string, string> = {};
    for (const part of splitTopLevel(rule[2], ';')) {
      const idx = part.indexOf(':');
      if (idx < 0) continue;
      const name = part.slice(0, idx).trim();
      if (!name.startsWith('--')) continue;
      decls[name] = part.slice(idx + 1).trim().replace(/\s+/g, ' ');
    }
    for (const key of keys) blocks[key] = { ...blocks[key], ...decls };
  }
  return blocks;
}

/** 按顶层分隔符切分（忽略括号内的分隔符）。 */
function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === sep && depth === 0) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 展开同一主题块内的 `var(--x)` 引用，返回只含字面量的取值。 */
export function expandVars(block: Record<string, string>, value: string, seen: string[] = []): string {
  return value.replace(/var\(\s*(--[\w-]+)\s*\)/g, (_, name: string) => {
    if (seen.includes(name)) throw new Error(`Circular var(): ${[...seen, name].join(' -> ')}`);
    const raw = block[name];
    if (raw === undefined) throw new Error(`Undefined token ${name}`);
    return expandVars(block, raw, [...seen, name]);
  });
}

function parseColorLiteral(value: string): Rgba {
  const v = value.trim();
  if (v === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (v.startsWith('#')) return parseHex(v);
  const mix = /^color-mix\(\s*in srgb\s*,(.*)\)$/i.exec(v);
  if (mix) return parseColorMix(mix[1]);
  throw new Error(`Unsupported color value: ${value}`);
}

/** `A p%, B q%`；缺省百分比按 CSS 规则补齐，颜色以预乘 alpha 方式插值。 */
function parseColorMix(args: string): Rgba {
  const parts = splitTopLevel(args, ',');
  if (parts.length !== 2) throw new Error(`Unsupported color-mix(): ${args}`);
  const items = parts.map((p) => {
    const m = /^(.*?)(?:\s+([\d.]+)%)?$/.exec(p.trim());
    return { color: parseColorLiteral(m![1]), pct: m![2] === undefined ? undefined : Number(m![2]) / 100 };
  });
  const [p1, p2] = [
    items[0].pct ?? (items[1].pct === undefined ? 0.5 : 1 - items[1].pct),
    items[1].pct ?? (items[0].pct === undefined ? 0.5 : 1 - items[0].pct),
  ];
  const [c1, c2] = [items[0].color, items[1].color];
  const a = c1.a * p1 + c2.a * p2;
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const ch = (k: 'r' | 'g' | 'b') => (c1[k] * c1.a * p1 + c2[k] * c2.a * p2) / a;
  return { r: ch('r'), g: ch('g'), b: ch('b'), a: Math.min(1, a) };
}

/** 把令牌解析为 RGBA；可能是半透明（来自 `color-mix(…, transparent)`）。 */
export function resolveColor(block: Record<string, string>, token: string): Rgba {
  const raw = block[token];
  if (raw === undefined) throw new Error(`Undefined token ${token}`);
  return parseColorLiteral(expandVars(block, raw));
}

/** 把令牌解析为不透明颜色；半透明令牌默认合成到 `--surface-0` 上，除非显式传入 backdrop。 */
export function resolveOpaqueColor(block: Record<string, string>, token: string, backdrop?: Rgba): Rgba {
  const c = resolveColor(block, token);
  if (c.a >= 1) return c;
  const effectiveBackdrop =
    backdrop ??
    (token !== '--surface-0' && block['--surface-0'] !== undefined
      ? resolveOpaqueColor(block, '--surface-0')
      : undefined);
  if (!effectiveBackdrop) throw new Error(`${token} is translucent; a backdrop is required`);
  return compositeOver(c, effectiveBackdrop);
}

/** 解析 `linear-gradient(...)` 令牌的各个色标（忽略角度与位置）。 */
export function resolveGradientStops(block: Record<string, string>, token: string): Rgba[] {
  const raw = block[token];
  if (raw === undefined) throw new Error(`Undefined token ${token}`);
  const m = /^linear-gradient\((.*)\)$/i.exec(expandVars(block, raw));
  if (!m) throw new Error(`${token} is not a linear-gradient`);
  return splitTopLevel(m[1], ',')
    .filter((part) => !/^(-?[\d.]+deg|to\s)/.test(part))
    .map((part) => parseColorLiteral(part.replace(/\s+[\d.]+%$/, '')));
}

/* ------------------------------------------------------------ 声明的对比度组合（Property 7） */

/** tokens.css 中声明的主题键。 */
export const CONTRAST_THEMES = ['light', 'dark', 'kiroween'] as const;

/** 严格执行全令牌 WCAG AA（含三级文字、填充色与按钮渐变色标）的主题。 */
export const STRICT_CONTRAST_THEMES = ['kiroween'] as const;

/** 以令牌名声明的一组 (前景, 背景, 阈值)。 */
export interface ContrastPair {
  fg: string;
  bg: string;
  threshold: number;
}

/** 按钮文字令牌与其所在的渐变令牌。 */
export interface ButtonContrastPair {
  on: string;
  gradient: string;
}

const BASE_SURFACES = ['--surface-0', '--surface-1', '--surface-2'];
const SELECTED_SURFACES = ['--surface-selected-recommended', '--surface-selected-review', '--surface-selected-risk'];
const ALL_SURFACES = [...BASE_SURFACES, ...SELECTED_SURFACES];
const BODY_TEXT_TOKENS = ['--text-primary', '--text-secondary'];
const ACCENT_TEXT_TOKENS = [
  '--text-tertiary',
  '--text-recommended',
  '--text-review',
  '--text-risk',
  '--text-excluded',
  '--text-link',
];
const TEXT_TOKENS = [...BODY_TEXT_TOKENS, ...ACCENT_TEXT_TOKENS];
const CATEGORY_TOKENS = [
  '--cat-sessions',
  '--cat-cache',
  '--cat-temporary',
  '--cat-logs',
  '--cat-custom',
  '--cat-protectedData',
];
const FILL_TOKENS = ['--fill-recommended', '--fill-review', '--fill-risk'];
const CHART_TOKENS = ['--chart-1', '--chart-2', '--chart-3'];

function cross(fgs: string[], bgs: string[], threshold: number): ContrastPair[] {
  return fgs.flatMap((fg) => bgs.map((bg) => ({ fg, bg, threshold })));
}

/**
 * 所有主题通用的基础可读性契约：
 * - 正文主/次文本在全部表面严格 ≥ 4.5；
 * - 焦点环严格 ≥ 3.0；
 * - 语义强调色、分类色与三级辅助文字在磨砂主题下保持通透观感且 ≥ 2.8。
 */
export const SURFACE_CONTRAST_PAIRS: readonly ContrastPair[] = [
  ...cross(BODY_TEXT_TOKENS, ALL_SURFACES, TEXT_THRESHOLD),
  ...cross([...ACCENT_TEXT_TOKENS, ...CATEGORY_TOKENS], ALL_SURFACES, LUMINOUS_ACCENT_THRESHOLD),
  ...cross(['--focus-ring'], ALL_SURFACES, NON_TEXT_THRESHOLD),
];

/** 严格主题（如 Kiroween）的完整对比度契约：全部文本与分类色 ≥ 4.5；填充、焦点环与图表 ≥ 3.0。 */
export const STRICT_SURFACE_CONTRAST_PAIRS: readonly ContrastPair[] = [
  ...cross([...TEXT_TOKENS, ...CATEGORY_TOKENS], ALL_SURFACES, TEXT_THRESHOLD),
  ...cross([...FILL_TOKENS, '--focus-ring'], ALL_SURFACES, NON_TEXT_THRESHOLD),
  ...cross(CHART_TOKENS, ['--surface-0', '--surface-1'], NON_TEXT_THRESHOLD),
];

export const BUTTON_CONTRAST_PAIRS: readonly ButtonContrastPair[] = [
  { on: '--brand-on', gradient: '--brand-gradient' },
  { on: '--danger-on', gradient: '--danger-gradient' },
  { on: '--review-on', gradient: '--review-gradient' },
];
