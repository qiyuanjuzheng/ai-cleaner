import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// 布局防回归（需求 11.1、11.13–11.15）：断言 app.css 中的关键声明。
const appCss = readFileSync(resolve(__dirname, 'app.css'), 'utf8');
const decorationsCss = readFileSync(resolve(__dirname, 'decorations.css'), 'utf8');

function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `missing rule ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start));
}

const px = (body: string, prop: string): number | null => {
  const match = body.match(new RegExp(`(?:^|[\\s;{])${prop}:\\s*(\\d+(?:\\.\\d+)?)px`));
  return match ? Number(match[1]) : null;
};

describe('layout CSS', () => {
  it('lets the disk footer grow and keeps the 5 px usage bar visible (11.1)', () => {
    const footer = ruleBody(appCss, '.disk-footer');
    expect(footer).toMatch(/min-height:\s*82px/);
    expect(footer).not.toMatch(/(?:^|[\s;{])height:/);
    expect(footer).toMatch(/padding:\s*12px 14px/);

    const track = ruleBody(appCss, '.disk-bar-track');
    expect(px(track, 'height')).toBe(5);
    expect(track).toMatch(/flex-shrink:\s*0/);
    expect(ruleBody(appCss, '.disk-bar-fill')).toMatch(/scaleX|transform/);
  });

  it('reserves traffic-light space only on macOS (11.13, 11.14)', () => {
    expect(ruleBody(appCss, '.sidebar-header')).toMatch(/padding:\s*0 14px/);
    expect(px(ruleBody(appCss, ":root[data-platform='macos'] .sidebar-header"), 'padding-left')).toBe(78);
  });

  it('keeps the Kiroween sidebar ghost offset in step with the header padding', () => {
    const base = px(ruleBody(decorationsCss, '.kw-sidebar-ghost'), 'left');
    const mac = px(ruleBody(decorationsCss, ":root[data-platform='macos'] .kw-sidebar-ghost"), 'left');
    expect(base).not.toBeNull();
    expect(mac! - base!).toBe(78 - 14);
  });

  it('lets the detail pane, list and rows shrink to avoid horizontal scrolling (11.15)', () => {
    for (const selector of ['.detail-pane', '.detail-content', '.virtual-list-viewport', '.virtual-list-content', '.item-row-card', '.item-row-main']) {
      expect(ruleBody(appCss, selector), selector).toMatch(/min-width:\s*0/);
    }
  });
});
