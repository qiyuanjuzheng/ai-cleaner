import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readCssWithImports } from '../test/readCss';
import { DURATION, EASING, motionDuration, onReducedMotionChange, prefersReducedMotion } from './motion';

const stylesDir = path.resolve(__dirname, '../styles');
const motionCss = readCssWithImports(path.join(stylesDir, 'motion.css'));
const componentCss = ['app.css', 'themePanel.css'].map((f) => ({
  file: f,
  css: readCssWithImports(path.join(stylesDir, f))
}));

function rootBlock(css: string): string {
  const start = css.indexOf(':root {');
  return css.slice(start, css.indexOf('}', start));
}

function fakeWindow(matches: boolean) {
  const listeners = new Set<(e: { matches: boolean }) => void>();
  return {
    listeners,
    matchMedia: () =>
      ({
        matches,
        addEventListener: (_: string, l: (e: { matches: boolean }) => void) => listeners.add(l),
        removeEventListener: (_: string, l: (e: { matches: boolean }) => void) => listeners.delete(l)
      }) as unknown as MediaQueryList
  };
}

describe('motion tokens', () => {
  it('CSS tokens match the TS constants', () => {
    const root = rootBlock(motionCss);
    for (const [name, ms] of Object.entries(DURATION)) {
      expect(root).toMatch(new RegExp(`--dur-${name}:\\s*${ms}ms;`));
    }
    for (const [name, value] of Object.entries(EASING)) {
      expect(root).toContain(`--ease-${name}: ${value};`);
    }
  });

  it('keeps hover/press within 80–160 ms and enter/exit within 160–320 ms', () => {
    for (const ms of [DURATION.press, DURATION.hover]) {
      expect(ms).toBeGreaterThanOrEqual(80);
      expect(ms).toBeLessThanOrEqual(160);
    }
    for (const ms of [DURATION.enter, DURATION.exit, DURATION.view, DURATION.emphasis]) {
      expect(ms).toBeGreaterThanOrEqual(160);
      expect(ms).toBeLessThanOrEqual(320);
    }
    expect(DURATION.count).toBeLessThanOrEqual(600);
  });

  it('component styles reference tokens instead of the old 1xx/2xx ms literals', () => {
    for (const { file, css } of componentCss) {
      const transitions = [...css.matchAll(/(?:transition|animation)\s*:([^;]+);/g)].map((m) => m[1]);
      for (const decl of transitions) {
        // 循环动画（秒级）与清理庆祝的专属编排不受 9.2/9.3 约束；其余不得出现毫秒字面量。
        if (/sparkle-pop/.test(decl)) continue;
        expect(decl, `${file}: ${decl}`).not.toMatch(/\b\d+ms\b/);
      }
    }
  });

  it('defines a single app-wide reduced-motion block that shortens fades to ≤ 100 ms', () => {
    expect(motionCss.match(/@media \(prefers-reduced-motion: reduce\)/g)).toHaveLength(1);
    for (const { css } of componentCss) expect(css).not.toContain('prefers-reduced-motion');
    const reduced = motionCss.slice(motionCss.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const name of ['enter', 'exit', 'view', 'emphasis']) {
      expect(reduced).toMatch(new RegExp(`--dur-${name}:\\s*100ms;`));
    }
    expect(reduced).toMatch(/--dur-count:\s*0ms;/);
    expect(reduced).toMatch(/\.orbital-ring-outer,[\s\S]*?animation:\s*none/);
    // 共享进入/退出模式（主题面板、模态框、Dock 等）在 Reduced_Motion 下只保留 100 ms 淡入淡出。
    expect(reduced).toMatch(/\.motion-popover\[data-state='open'\][\s\S]*?animation:\s*motion-fade-in 100ms/);
    expect(reduced).toMatch(/\.motion-dock\[data-state='closed'\][\s\S]*?animation:\s*motion-fade-out 100ms/);
    // 侧边栏视图进入在 Reduced_Motion 下改为 100 ms 淡入。
    expect(reduced).toMatch(/\.motion-view-enter\s*\{[^}]*animation:\s*motion-fade-in 100ms/);
    // 会话详情展开/收起与列表单行退出在 Reduced_Motion 下同样只保留 100 ms 淡入淡出（AICL-43）。
    expect(reduced).toMatch(/\.session-detail-panel\[data-state='open'\][\s\S]*?animation:\s*motion-fade-in 100ms/);
    expect(reduced).toMatch(/\.session-detail-panel\[data-state='closed'\][\s\S]*?animation:\s*motion-fade-out 100ms/);
    expect(reduced).toMatch(/\.row-exit-item\[data-state='closed'\][\s\S]*?animation:\s*motion-fade-out 100ms/);
  });
});

describe('sidebar view transition', () => {
  it('enters over --dur-view with opacity + translateY(6px) only, no exit and no lingering transform', () => {
    const keyframes = motionCss.match(/@keyframes motion-view-in\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(keyframes).toMatch(/from\s*\{\s*opacity:\s*0;\s*transform:\s*translateY\(6px\);\s*\}/);
    expect(keyframes).toMatch(/to\s*\{\s*opacity:\s*1;\s*transform:\s*none;\s*\}/);
    const props = [...keyframes.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
    expect(new Set(props)).toEqual(new Set(['opacity', 'transform']));
    expect(motionCss).toMatch(
      /\.motion-view-enter\s*\{\s*animation:\s*motion-view-in var\(--dur-view\) var\(--ease-enter\) backwards;/
    );
    expect(motionCss).not.toMatch(/motion-view-out/);
    expect(DURATION.view).toBe(260);
  });
});

describe('reduced-motion query', () => {
  it('reads the OS preference and treats a missing matchMedia as full motion', () => {
    expect(prefersReducedMotion(fakeWindow(true))).toBe(true);
    expect(prefersReducedMotion(fakeWindow(false))).toBe(false);
    expect(prefersReducedMotion(null)).toBe(false);
    expect(prefersReducedMotion({} as Window)).toBe(false);
  });

  it('notifies and unsubscribes on preference changes', () => {
    const win = fakeWindow(false);
    const seen: boolean[] = [];
    const off = onReducedMotionChange((r) => seen.push(r), win);
    win.listeners.forEach((l) => l({ matches: true }));
    off();
    expect(seen).toEqual([true]);
    expect(win.listeners.size).toBe(0);
  });

  it('collapses durations under reduced motion', () => {
    expect(motionDuration('enter', false)).toBe(220);
    expect(motionDuration('enter', true)).toBe(100);
    expect(motionDuration('emphasis', true)).toBe(100);
    expect(motionDuration('count', true)).toBe(0);
    expect(motionDuration('hover', true)).toBe(140);
  });
});
