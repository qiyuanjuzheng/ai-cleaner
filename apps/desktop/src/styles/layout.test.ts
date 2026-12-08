import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// 布局防回归（需求 11.1、11.13–11.15）：断言 app.css 中的关键声明。
// 统一折叠 \r\n，避免 Windows 检出 CRLF 导致多行选择器匹配失败。
const appCss = readFileSync(resolve(__dirname, 'app.css'), 'utf8').replace(/\r\n/g, '\n');
const decorationsCss = readFileSync(resolve(__dirname, 'decorations.css'), 'utf8').replace(/\r\n/g, '\n');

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
    expect(ruleBody(appCss, '.sidebar-header')).toMatch(/padding:\s*0 16px 0 20px/);
    expect(ruleBody(appCss, ":root[data-platform='macos'] .sidebar-header")).toMatch(/padding:\s*40px 16px 12px 20px/);
  });

  it('keeps the Kiroween sidebar ghost offset in step with the header padding', () => {
    const base = px(ruleBody(decorationsCss, '.kw-sidebar-ghost'), 'top');
    const mac = px(ruleBody(decorationsCss, ":root[data-platform='macos'] .kw-sidebar-ghost"), 'top');
    expect(base).toBe(15);
    expect(mac).toBe(43);
  });

  it('keeps Control_Bar buttons on one line and lets only the segments and search box shrink (11.2, 11.3)', () => {
    for (const selector of ['.control-bar button', '.toolbar-btn', '.segmented-btn']) {
      const body = ruleBody(appCss, selector);
      expect(body, selector).toMatch(/white-space:\s*nowrap/);
      expect(body, selector).toMatch(/flex-shrink:\s*0/);
    }

    const track = ruleBody(appCss, '.control-bar .segmented-track');
    expect(track).toMatch(/flex:\s*0 1 auto/);
    expect(track).toMatch(/min-width:\s*0/);
    expect(track).toMatch(/overflow-x:\s*auto/);
    expect(track).toMatch(/scrollbar-width:\s*none/);
    expect(track).toMatch(/(?:^|[\s;{])mask-image:\s*linear-gradient/);
    expect(track).toMatch(/-webkit-mask-image:\s*linear-gradient/);
    expect(ruleBody(appCss, '.control-bar .segmented-track::-webkit-scrollbar')).toMatch(/display:\s*none/);

    const search = ruleBody(appCss, '.search-box');
    expect(search).toMatch(/flex:\s*0 1 220px/);
    expect(px(search, 'min-width')).toBe(140);
    expect(search).not.toMatch(/(?:^|[\s;{])width:/);
  });

  it('adapts the Control_Bar to the detail pane width via container queries (11.2, 11.3)', () => {
    const content = ruleBody(appCss, '.detail-content');
    expect(content).toMatch(/container-type:\s*inline-size/);
    expect(content).toMatch(/container-name:\s*detail/);

    const query = (max: string): string => {
      const start = appCss.indexOf(`@container detail (max-width: ${max})`);
      expect(start, `missing @container (max-width: ${max})`).toBeGreaterThanOrEqual(0);
      const next = appCss.indexOf('\n}', start);
      return appCss.slice(start, next);
    };

    // < 760 px：“项目会话”只剩图标
    expect(query('759.98px')).toMatch(/\.control-bar-collapsible-label\s*\{\s*display:\s*none/);
    // < 640 px：分段控件隐藏，菜单中的“分类”分组出现
    const narrow = query('639.98px');
    expect(narrow).toMatch(/\.control-bar > \.segmented-track\s*\{\s*display:\s*none/);
    expect(narrow).toMatch(/\.control-menu-category\s*\{\s*display:\s*flex/);
    // 宽容器（及不支持容器查询时）菜单分组默认隐藏，不会与分段控件同时可见
    expect(ruleBody(appCss, '.control-menu-category')).toMatch(/display:\s*none/);
  });

  it('hides row actions with opacity only and reveals them on hover, focus-within and selection (11.9, 11.10)', () => {
    const actions = ruleBody(appCss, '.row-actions');
    expect(actions).toMatch(/opacity:\s*0/);
    expect(actions).toMatch(/transition:\s*opacity var\(--dur-hover\)/);
    expect(actions).not.toMatch(/visibility|display:\s*none/);

    const reveal = ruleBody(
      appCss,
      '.item-row-card:hover .row-actions,\n.item-row-card:focus-within .row-actions,\n.item-row-card.is-selected .row-actions',
    );
    expect(reveal).toMatch(/opacity:\s*1/);

    const touch = appCss.slice(appCss.indexOf('@media (hover: none)'));
    expect(touch).toMatch(/^@media \(hover: none\) \{\s*\.row-actions \{\s*opacity:\s*1/);
  });

  it('compacts the Dashboard_Card without the duplicate hairline bar (11.8)', () => {
    expect(appCss).not.toMatch(/\.hairline-bar/);
    expect(ruleBody(appCss, '.dashboard-wrap')).toMatch(/padding:\s*2px 20px 8px/);
    const inner = ruleBody(appCss, '.dashboard-inner');
    expect(inner).toMatch(/padding:\s*12px 14px/);
    expect(inner).not.toMatch(/gap:/);
    expect(px(ruleBody(appCss, '.tier-strip'), 'height')).toBe(46);
  });

  it('pads the list end by the measured dock height (11.7) and fits 5 rows at 1020×660 (11.12)', () => {
    expect(ruleBody(appCss, '.virtual-list-content')).toMatch(
      /margin:\s*0 20px calc\(var\(--dock-height, 0px\) \+ 28px\)/,
    );

    // 660 px 高度预算：工具栏 48 + Dashboard（外层 2+8，卡片内边距 12×2，内容 max(环形 90, 标题行 42 + 10 + 分档 46)，边框 2）+ Control_Bar 40。
    const wrap = 2 + 8;
    const card = 12 * 2 + Math.max(90, 42 + 10 + px(ruleBody(appCss, '.tier-strip'), 'height')!) + 2;
    expect(card).toBeLessThanOrEqual(130);
    const listArea = 660 - 48 - (wrap + card) - 40;
    // Dock 最高为单个 48 px 胶囊，距底部 18 px；可见且不被 Dock 覆盖的区域须容纳 1 个分组标题与 5 行。
    const dockOccupied = 18 + 48;
    expect(listArea - dockOccupied).toBeGreaterThanOrEqual(38 + 5 * 62);
  });

  it('lets the detail pane, list and rows shrink to avoid horizontal scrolling (11.15)', () => {
    for (const selector of ['.detail-pane', '.detail-content', '.virtual-list-viewport', '.virtual-list-content', '.item-row-card', '.item-row-main']) {
      expect(ruleBody(appCss, selector), selector).toMatch(/min-width:\s*0/);
    }
  });

  it('lets long session titles fill the row width and truncates badges before the title (AICL-69, 11.6)', () => {
    const title = ruleBody(appCss, '.item-row-title');
    // 标题可收缩、无人为宽度上限：只有真正放不下才截断，不提前在 70% 处留白。
    expect(title).toMatch(/flex:\s*0 1 auto/);
    expect(title).toMatch(/min-width:\s*0/);
    expect(title).toMatch(/text-overflow:\s*ellipsis/);
    expect(title).not.toMatch(/max-width/);

    // 次要徽标（项目名、来源）先于标题压缩：高收缩权重先到 2.5em 下限。
    const badge = ruleBody(appCss, '.badge-pill.badge-shrink');
    expect(badge).toMatch(/flex-shrink:\s*8/);
    expect(badge).toMatch(/min-width:\s*2\.5em/);
    expect(badge).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('drops the project header path display and turns the folder icon into a reveal button (AICL-69)', () => {
    // 头部不再展示工作区路径：既不占宽度挤压标题，也不再有 .project-header-path 样式
    expect(appCss).not.toMatch(/\.project-header-path/);

    // 文件夹图标是打开目录的入口：可点击、悬停有反馈
    const reveal = ruleBody(appCss, '.project-header-reveal-btn');
    expect(reveal).toMatch(/cursor:\s*pointer/);
    expect(reveal).toMatch(/flex-shrink:\s*0/);
    expect(appCss).toMatch(/\.project-header-reveal-btn:hover \{/);
  });
});
