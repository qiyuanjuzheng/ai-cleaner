/**
 * 路径中间省略（需求 11.4、11.5）。
 *
 * 按 `/` 或 `\` 切分路径，保留首段（如 `~`、`C:` 或根）与最后一段，把中间段折叠为 `…`，
 * 直到放得下给定宽度。宽度测量通过可注入的 measure 函数完成，便于在 jsdom 中测试；
 * 浏览器中使用共享的 canvas `measureText`，并按字体 + 文本缓存宽度。
 */

export const ELLIPSIS = '…';

/** 返回文本的渲染宽度（px）。 */
export type MeasureText = (text: string) => number;

export interface EllipsizeResult {
  /** 显示文本。 */
  text: string;
  /** 是否发生了省略。 */
  truncated: boolean;
  /** 该结果对 [validFrom, validTo) 范围内的任意预算都成立，用于区间缓存。 */
  validFrom: number;
  validTo: number;
}

interface SplitPath {
  sep: string;
  head: string;
  middle: string[];
  last: string;
  /** 末尾分隔符（如 `dir/`），附在最后一段之后。 */
  trailing: string;
}

function splitPath(path: string): SplitPath | null {
  const sep = path.includes('\\') && !path.includes('/') ? '\\' : '/';
  let body = path;
  let trailing = '';
  while (body.length > 1 && (body.endsWith('/') || body.endsWith('\\'))) {
    trailing = body.slice(-1) + trailing;
    body = body.slice(0, -1);
  }
  const parts = body.split(/[\\/]/);
  if (parts.length < 2) return null;
  return {
    sep,
    head: parts[0],
    middle: parts.slice(1, -1),
    last: parts[parts.length - 1],
    trailing,
  };
}

/**
 * 生成从长到短的候选文本：完整路径 → 逐步折叠中间段 → `head/…/last` → `…/last` → `…last`。
 * 折叠时优先保留靠近末段的目录（信息量更大）。
 */
export function pathCandidates(path: string): string[] {
  const split = splitPath(path);
  if (!split) return [path];
  const { sep, head, middle, last, trailing } = split;
  const tail = `${last}${trailing}`;
  const candidates = [path];
  for (let kept = middle.length - 1; kept >= 0; kept -= 1) {
    const keepLeft = Math.floor(kept / 2);
    const keepRight = kept - keepLeft;
    const left = middle.slice(0, keepLeft);
    const right = keepRight > 0 ? middle.slice(middle.length - keepRight) : [];
    candidates.push([head, ...left, ELLIPSIS, ...right, tail].join(sep));
  }
  if (middle.length === 0) {
    candidates.push([head, ELLIPSIS, tail].join(sep));
  }
  candidates.push(`${ELLIPSIS}${sep}${tail}`, `${ELLIPSIS}${tail}`);
  return candidates.filter((c, i) => candidates.indexOf(c) === i);
}

/**
 * 返回能放进 maxWidth 的最长候选。所有候选都放不下时返回最短候选（交给 CSS 截断）。
 */
export function ellipsizePath(path: string, maxWidth: number, measure: MeasureText): EllipsizeResult {
  const candidates = pathCandidates(path);
  let upper = Number.POSITIVE_INFINITY;
  for (let i = 0; i < candidates.length; i += 1) {
    const text = candidates[i];
    const width = measure(text);
    if (width <= maxWidth) {
      return { text, truncated: i > 0, validFrom: width, validTo: upper };
    }
    upper = Math.min(upper, width);
  }
  const shortest = candidates[candidates.length - 1];
  return { text: shortest, truncated: candidates.length > 1, validFrom: 0, validTo: upper };
}

/**
 * 区间缓存：每条路径保存若干 [validFrom, validTo) 区间及其结果，窗口缩放时命中已有区间即可，
 * 不必重新测量。超过上限时整体清空，避免无界增长。
 */
export class PathEllipsisCache {
  private readonly entries = new Map<string, EllipsizeResult[]>();

  constructor(private readonly maxPaths = 4000) {}

  get(key: string, path: string, maxWidth: number, measure: MeasureText): EllipsizeResult {
    const cacheKey = `${key}\u0000${path}`;
    const ranges = this.entries.get(cacheKey);
    if (ranges) {
      for (const range of ranges) {
        if (maxWidth >= range.validFrom && maxWidth < range.validTo) return range;
      }
    }
    const result = ellipsizePath(path, maxWidth, measure);
    if (!ranges && this.entries.size >= this.maxPaths) this.entries.clear();
    const list = this.entries.get(cacheKey) ?? [];
    list.push(result);
    this.entries.set(cacheKey, list);
    return result;
  }

  get size(): number {
    return this.entries.size;
  }
}

let sharedContext: CanvasRenderingContext2D | null | undefined;
const widthCache = new Map<string, number>();
const WIDTH_CACHE_MAX = 20000;

/** 共享 canvas 上下文；不可用（如 jsdom）时返回 null。 */
function canvasContext(): CanvasRenderingContext2D | null {
  if (sharedContext !== undefined) return sharedContext;
  try {
    sharedContext = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  } catch {
    sharedContext = null;
  }
  return sharedContext;
}

/**
 * 返回按 CSS font 简写测量文本的函数，宽度按字体 + 文本缓存。
 * canvas 不可用时返回 null，调用方应直接显示完整路径。
 */
export function canvasMeasurer(font: string): MeasureText | null {
  const ctx = canvasContext();
  if (!ctx) return null;
  return (text: string) => {
    const key = `${font}\u0000${text}`;
    const cached = widthCache.get(key);
    if (cached !== undefined) return cached;
    if (ctx.font !== font) ctx.font = font;
    const width = ctx.measureText(text).width;
    if (widthCache.size >= WIDTH_CACHE_MAX) widthCache.clear();
    widthCache.set(key, width);
    return width;
  };
}

/** 全局共享的路径省略区间缓存。 */
export const sharedPathEllipsisCache = new PathEllipsisCache();
