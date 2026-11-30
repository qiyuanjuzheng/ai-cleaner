import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THEME_REGISTRY, themeDefinitionForKey } from '../../lib/themes';
import { GHOST_PATH } from './ghost';
import {
  BAT_FLIGHT_MS,
  BAT_MAX_DELAY_MS,
  BAT_MIN_DELAY_MS,
  KiroweenDecorations,
  nextBatDelay,
} from './KiroweenDecorations';

const css = readFileSync(resolve(__dirname, '../../styles/decorations.css'), 'utf8');

function ruleBody(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start));
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('KiroweenDecorations', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    setHidden(false);
  });

  it('is registered only as the Kiroween decoration', () => {
    expect(themeDefinitionForKey('kiroween')?.decoration).toBe(KiroweenDecorations);
    expect(THEME_REGISTRY.filter((t) => t.decoration).map((t) => t.key)).toEqual(['kiroween']);
  });

  it('renders an aria-hidden, non-interactive fixed layer between canvas and dock', () => {
    render(<KiroweenDecorations />);
    const layer = screen.getByTestId('kiroween-decorations');
    expect(layer).toHaveAttribute('aria-hidden', 'true');
    const body = ruleBody('.kiroween-decorations');
    expect(body).toMatch(/position:\s*fixed/);
    expect(body).toMatch(/pointer-events:\s*none/);
    const z = Number(body.match(/z-index:\s*(\d+)/)?.[1]);
    expect(z).toBeGreaterThan(1); // .detail-content
    expect(z).toBeLessThan(20); // .bottom-dock-layer，模态框为 100
    // 复用唯一的幽灵路径
    expect(layer.querySelector('.kw-sidebar-ghost path')?.getAttribute('d')).toBe(GHOST_PATH);
    expect(layer.querySelector('.kw-cobweb')).not.toBeNull();
    expect(layer.querySelectorAll('.kw-mist-layer')).toHaveLength(2);
    const ambientBats = screen.getAllByTestId('kiroween-ambient-bat');
    expect(ambientBats.length).toBeGreaterThanOrEqual(3);
    for (const bat of ambientBats) {
      expect(bat.querySelector('.kw-bat-wing-l')).not.toBeNull();
      expect(bat.querySelector('.kw-bat-wing-r')).not.toBeNull();
    }
  });

  it('keeps the specified sizes, opacities and drift periods', () => {
    expect(ruleBody('.kw-sidebar-ghost')).toMatch(/width:\s*18px/);
    expect(ruleBody('.kw-sidebar-ghost')).toMatch(/3\.2s/);
    expect(ruleBody('.kw-cobweb')).toMatch(/width:\s*120px/);
    expect(ruleBody('.kw-cobweb')).toMatch(/opacity:\s*0\.18/);
    expect(ruleBody('.kw-mist')).toMatch(/height:\s*120px/);
    expect(ruleBody('.kw-mist-a')).toMatch(/40s/);
    expect(ruleBody('.kw-mist-b')).toMatch(/60s/);
    for (const sel of ['.kw-mist-a', '.kw-mist-b']) {
      expect(Number(ruleBody(sel).match(/opacity:\s*([\d.]+)/)?.[1])).toBeLessThanOrEqual(0.35);
    }
  });

  it('picks bat delays within 25–40 s', () => {
    expect(nextBatDelay(() => 0)).toBe(BAT_MIN_DELAY_MS);
    expect(nextBatDelay(() => 1)).toBe(BAT_MAX_DELAY_MS);
    for (let i = 0; i < 50; i += 1) {
      const d = nextBatDelay();
      expect(d).toBeGreaterThanOrEqual(BAT_MIN_DELAY_MS);
      expect(d).toBeLessThanOrEqual(BAT_MAX_DELAY_MS);
    }
  });

  it('flies a bat after the delay, and schedules nothing while the window is hidden', () => {
    const { unmount } = render(<KiroweenDecorations />);
    expect(screen.queryByTestId('kiroween-bat')).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(BAT_MAX_DELAY_MS));
    expect(screen.getByTestId('kiroween-bat')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(BAT_FLIGHT_MS + 500));
    expect(screen.queryByTestId('kiroween-bat')).not.toBeInTheDocument();

    act(() => setHidden(true));
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(BAT_MAX_DELAY_MS * 2));
    expect(screen.queryByTestId('kiroween-bat')).not.toBeInTheDocument();

    act(() => setHidden(false));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never schedules a bat flyby under Reduced_Motion (需求 6.15)', () => {
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: query.includes('prefers-reduced-motion: reduce'),
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    try {
      render(<KiroweenDecorations />);
      // 静态装饰仍然显示
      expect(screen.getByTestId('kiroween-decorations').querySelector('.kw-sidebar-ghost')).not.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      act(() => vi.advanceTimersByTime(BAT_MAX_DELAY_MS * 2));
      expect(screen.queryByTestId('kiroween-bat')).not.toBeInTheDocument();
    } finally {
      matchMedia.mockRestore();
    }
  });
});

/** 去掉注释与 @keyframes 块，返回 [选择器列表, 声明体] 的平铺规则。 */
function flatRules(source: string): Array<{ selectors: string[]; body: string }> {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@keyframes\s+[\w-]+\s*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '');
  return [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(',').map((s) => s.trim()),
    body: m[2],
  }));
}

/** 截取 motion.css 中唯一的 Reduced_Motion 媒体查询块（按括号配对）。 */
function reducedMotionBlock(source: string): string {
  const start = source.indexOf('@media (prefers-reduced-motion: reduce)');
  expect(start).toBeGreaterThanOrEqual(0);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) return source.slice(open + 1, i);
  }
  throw new Error('unterminated reduced-motion block');
}

describe('Kiroween decoration CSS against motion.css (需求 6.14、6.15)', () => {
  const motion = readFileSync(resolve(__dirname, '../../styles/motion.css'), 'utf8');
  const animated = flatRules(css)
    .filter((r) => /(^|;|\s)animation(-name)?\s*:/.test(r.body))
    .flatMap((r) => r.selectors.map((s) => s.replace(/^:root\[data-theme-key='kiroween'\]\s+/, '')));

  it('finds the animated decoration selectors', () => {
    expect(animated).toEqual(
      expect.arrayContaining(['.kw-sidebar-ghost', '.kw-mist-a', '.kw-mist-b', '.kw-bat', '.kw-ghost-float', '.kw-scan-arc', '.kw-orbit-x']),
    );
  });

  it('never re-enables play state, so the data-window-hidden pause applies to decorations', () => {
    expect(css).not.toMatch(/animation-play-state/);
    expect(css).not.toMatch(/animation\s*:[^;]*\brunning\b/);
  });

  it('gives every animated decoration a static override in the single reduced-motion block', () => {
    expect(css).not.toMatch(/prefers-reduced-motion/);
    expect(motion.match(/prefers-reduced-motion/g)).toHaveLength(1);
    const reduced = flatRules(reducedMotionBlock(motion));
    const isStatic = (body: string) =>
      /animation:\s*none\s*!important|display:\s*none\s*!important|animation:\s*motion-fade-in 100ms[^;]*!important/.test(body);
    // 装饰层自身的元素（.kw-mist-a/b 共用 .kw-mist-layer）；其余选择器由 motion.css 直接列出。
    const aliases: Record<string, string> = { '.kw-mist-a': '.kw-mist-layer', '.kw-mist-b': '.kw-mist-layer' };
    const uncovered = animated.filter((selector) => {
      const target = aliases[selector] ?? selector;
      return !reduced.some(
        (r) => isStatic(r.body) && r.selectors.some((s) => s === target || s.startsWith(`${target}:`)),
      );
    });
    expect(uncovered).toEqual([]);
  });
});
