// Feature: theme-system-and-motion-redesign, Property 11: 路径中间省略
import { act, render } from '@testing-library/react';
import fc from 'fast-check';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MiddleEllipsisPath } from '../components/MiddleEllipsisPath';
import { ELLIPSIS, PathEllipsisCache, ellipsizePath } from './pathEllipsis';
import type { MeasureText } from './pathEllipsis';

/**
 * jsdom 没有 canvas 与布局：组件渲染部分用等宽 canvas 替身（每字符 1 px）
 * 和可手动触发的 ResizeObserver（组件共享一个观察器，替身须在首次渲染前安装）。
 */
type ResizeCallback = (entries: Array<{ target: Element; contentRect: { width: number } }>) => void;
let resizeCallback: ResizeCallback | null = null;
const OriginalResizeObserver = globalThis.ResizeObserver;
class ControlledResizeObserver {
  constructor(callback: ResizeCallback) {
    resizeCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
const fakeContext = {
  font: '',
  measureText: (text: string) => ({ width: [...text].length }),
};
beforeAll(() => {
  globalThis.ResizeObserver = ControlledResizeObserver as unknown as typeof ResizeObserver;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => fakeContext as unknown as CanvasRenderingContext2D,
  );
});
afterAll(() => {
  globalThis.ResizeObserver = OriginalResizeObserver;
  vi.restoreAllMocks();
});

const NUM_RUNS = 200;

/** 段名字符：ASCII、空格、点、横线、CJK 与其他 unicode；不含分隔符与省略号本身。 */
const segmentChar = fc.constantFrom(
  ...'abcxyzABZ0129 ._-~@'.split(''),
  '中',
  '文',
  '路',
  '径',
  'é',
  'ß',
  'Ω',
  'ü',
);
const segmentArb = fc
  .array(segmentChar, { minLength: 1, maxLength: 12 })
  .map((chars) => chars.join(''));

interface GeneratedPath {
  path: string;
  /** 末段（含末尾分隔符），输出必须以它结尾。 */
  tail: string;
}

const posixArb: fc.Arbitrary<GeneratedPath> = fc
  .record({
    root: fc.constantFrom('', '/', '~/'),
    segments: fc.array(segmentArb, { minLength: 1, maxLength: 8 }),
    trailing: fc.boolean(),
  })
  .map(({ root, segments, trailing }) => {
    const last = segments[segments.length - 1];
    const suffix = trailing ? '/' : '';
    return { path: `${root}${segments.join('/')}${suffix}`, tail: `${last}${suffix}` };
  });

const windowsArb: fc.Arbitrary<GeneratedPath> = fc
  .record({
    root: fc.oneof(
      fc.constantFrom('C:\\', 'D:\\'),
      segmentArb.map((server) => `\\\\${server}\\`),
    ),
    segments: fc.array(segmentArb, { minLength: 1, maxLength: 8 }),
    trailing: fc.boolean(),
  })
  .map(({ root, segments, trailing }) => {
    const last = segments[segments.length - 1];
    const suffix = trailing ? '\\' : '';
    return { path: `${root}${segments.join('\\')}${suffix}`, tail: `${last}${suffix}` };
  });

const pathArb = fc.oneof(posixArb, windowsArb);

const CJK = /[\u4e00-\u9fff]/;

/** 按字符宽度表测量：ASCII 随机宽度，CJK 更宽，省略号单独取值。 */
const measureArb: fc.Arbitrary<MeasureText> = fc
  .record({
    base: fc.integer({ min: 4, max: 9 }),
    jitter: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 8, maxLength: 8 }),
    cjk: fc.integer({ min: 10, max: 16 }),
    ellipsis: fc.integer({ min: 3, max: 14 }),
  })
  .map(({ base, jitter, cjk, ellipsis }) => {
    const widthOf = (ch: string) => {
      if (ch === ELLIPSIS) return ellipsis;
      if (CJK.test(ch)) return cjk;
      return base + jitter[(ch.codePointAt(0) ?? 0) % jitter.length] * 0.5;
    };
    return (text: string) => [...text].reduce((sum, ch) => sum + widthOf(ch), 0);
  });

/** 预算 ≥ width("…" + 末段)，并覆盖“放不下”到“完全放得下”的整个区间。 */
const caseArb = fc
  .tuple(pathArb, measureArb, fc.double({ min: 0, max: 1.2, noNaN: true }))
  .map(([generated, measure, t]) => {
    const minBudget = measure(`${ELLIPSIS}${generated.tail}`);
    const full = measure(generated.path);
    const budget = minBudget + t * Math.max(0, full - minBudget);
    return { ...generated, measure, budget };
  });

describe('Property 11: 路径中间省略', () => {
  /**
   * Feature: theme-system-and-motion-redesign, Property 11: 路径中间省略
   * **Validates: Requirements 11.4, 11.5**
   */
  it('keeps the full last segment, ellipsizes only when needed, and fits the budget', () => {
    fc.assert(
      fc.property(caseArb, ({ path, tail, measure, budget }) => {
        const { text, truncated } = ellipsizePath(path, budget, measure);
        const fits = measure(path) <= budget;

        // 末段完整保留在结尾，且前面是分隔符或省略号（不是被截断的半段）。
        expect(text.endsWith(tail)).toBe(true);
        if (text !== tail) {
          const before = text.slice(0, text.length - tail.length);
          expect(/[\\/…]$/.test(before)).toBe(true);
        }
        // 仅在需要时出现省略号。
        expect(text.includes(ELLIPSIS)).toBe(!fits);
        expect(truncated).toBe(!fits);
        if (fits) expect(text).toBe(path);
        // 测得宽度不超过预算。
        expect(measure(text)).toBeLessThanOrEqual(budget);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  /**
   * Feature: theme-system-and-motion-redesign, Property 11: 路径中间省略（区间缓存一致）
   * **Validates: Requirements 11.4**
   */
  it('returns the same result from the range cache as a fresh call for any width in the range', () => {
    fc.assert(
      fc.property(caseArb, fc.double({ min: 0, max: 1, noNaN: true }), ({ path, measure, budget }, u) => {
        const cache = new PathEllipsisCache();
        const first = cache.get('font', path, budget, measure);
        expect(first.text).toBe(ellipsizePath(path, budget, measure).text);
        expect(budget).toBeGreaterThanOrEqual(first.validFrom);
        expect(budget).toBeLessThan(first.validTo);

        const to = Number.isFinite(first.validTo) ? first.validTo : first.validFrom + 1000;
        let width = first.validFrom + u * (to - first.validFrom);
        if (width >= to) width = first.validFrom;
        const cached = cache.get('font', path, width, measure);
        expect(cached.text).toBe(first.text);
        expect(cached.text).toBe(ellipsizePath(path, width, measure).text);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  /**
   * Feature: theme-system-and-motion-redesign, Property 11: 路径中间省略（title 与无障碍文本含完整路径）
   * **Validates: Requirements 11.5**
   */
  it('renders the full path in title and screen reader text while the visible text keeps the last segment', () => {
    fc.assert(
      fc.property(pathArb, fc.integer({ min: 0, max: 80 }), ({ path, tail }, extra) => {
        const view = render(createElement(MiddleEllipsisPath, { path }));
        try {
          const container = view.container.querySelector('.middle-ellipsis') as HTMLElement;
          const visible = view.container.querySelector('.middle-ellipsis-path') as HTMLElement;
          const srOnly = view.container.querySelector('.sr-only') as HTMLElement;
          // 等宽测量（每字符 1 px）+ 2 px 安全余量：容器宽度 ≥ “…末段” + 2。
          const width = [...`${ELLIPSIS}${tail}`].length + 2 + extra;
          act(() => {
            resizeCallback?.([{ target: container, contentRect: { width } }]);
          });
          expect(container.getAttribute('title')).toBe(path);
          expect(srOnly.textContent).toBe(path);
          expect(visible.getAttribute('aria-hidden')).toBe('true');
          const text = visible.textContent ?? '';
          expect(text.endsWith(tail)).toBe(true);
          expect([...text].length).toBeLessThanOrEqual(width - 2);
        } finally {
          view.unmount();
        }
      }),
      { numRuns: 25 },
    );
  });
});
