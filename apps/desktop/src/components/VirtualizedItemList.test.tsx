import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { motionDuration } from '../lib/motion';
import {
  captureVisibleRowKeys,
  listSignatureOf,
  ROW_ENTER_MAX,
  ROW_ENTER_STAGGER_MS,
  VirtualizedItemList,
} from './VirtualizedItemList';
import { ITEMS_PAGE_SIZE, type ItemPage } from '../lib/virtualRows';
import type { CleanableItemDTO, ItemGroupDTO, ProjectItemGroupDTO } from '../rpc/types';

// jsdom 不做布局：给列表视口一个 620 px 的高度，其余元素为 0。
const VIEWPORT_HEIGHT = 620;
const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('virtual-list-viewport') ? VIEWPORT_HEIGHT : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('virtual-list-viewport') ? 800 : 0;
    },
  });
});

afterAll(() => {
  if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
});

function makeItem(index: number): CleanableItemDTO {
  return {
    id: `item-${index}`,
    path: `/Users/me/.cache/item-${index}`,
    preferredTitle: `Item ${index}`,
    category: 'cache',
    recommendation: 'recommended',
    sizeBytes: 1024,
    modifiedAt: '2025-01-01T00:00:00Z',
    selected: false,
    isDirectory: false,
    safetyNote: 'safe',
  } as unknown as CleanableItemDTO;
}

function pagesFor(count: number): Map<number, ItemPage> {
  const pages = new Map<number, ItemPage>();
  for (let i = 0; i < count; i += 1) {
    const page = Math.floor(i / ITEMS_PAGE_SIZE);
    if (!pages.has(page)) pages.set(page, { items: [], selectionRevision: 0 });
    pages.get(page)!.items.push(makeItem(i));
  }
  return pages;
}

function groupsFor(count: number, allBulkSelected = false): ItemGroupDTO[] {
  return [{ recommendation: 'recommended', itemCount: count, totalBytes: count * 1024, allBulkSelected }];
}

const noop = () => {};

/** 从 count 个条目中移除 removed 指定的原始序号，模拟排除/清理后的分页数据。 */
function pagesWithout(count: number, removed: number[]): Map<number, ItemPage> {
  const pages = new Map<number, ItemPage>();
  let position = 0;
  for (let i = 0; i < count; i += 1) {
    if (removed.includes(i)) continue;
    const page = Math.floor(position / ITEMS_PAGE_SIZE);
    if (!pages.has(page)) pages.set(page, { items: [], selectionRevision: 0 });
    pages.get(page)!.items.push(makeItem(i));
    position += 1;
  }
  return pages;
}

function renderList(props: {
  count: number;
  viewportKey?: string;
  allBulkSelected?: boolean;
  removed?: number[];
}) {
  const element = (p: typeof props) => (
    <VirtualizedItemList
      header={<div />}
      groups={groupsFor(p.count - (p.removed?.length ?? 0), p.allBulkSelected)}
      total={p.count - (p.removed?.length ?? 0)}
      pageItems={p.removed ? pagesWithout(p.count, p.removed) : pagesFor(p.count)}
      selectionRevision={0}
      onRequestPage={noop}
      onToggleItem={noop}
      onToggleSection={noop}
      onExcludeItem={noop}
      onRevealItem={noop}
      onCopyPath={noop}
      onInspectFullTitle={noop}
      isBusy={false}
      platform="macos"
      hasActiveFilters={false}
      excludedCount={0}
      onResetFilters={noop}
      onRescan={noop}
      onOpenExcluded={noop}
      viewportKey={p.viewportKey ?? 'all'}
    />
  );
  const result = render(element(props));
  return { ...result, rerenderWith: (next: typeof props) => result.rerender(element(next)) };
}

const list = () => screen.getByTestId('virtual-item-list');
const epoch = () => Number(list().getAttribute('data-list-epoch'));
const enteringRows = () => Array.from(list().querySelectorAll<HTMLElement>('.virtual-row[data-enter]'));

function setScrollTop(element: HTMLElement, value: number) {
  Object.defineProperty(element, 'scrollTop', { configurable: true, writable: true, value });
  fireEvent.scroll(element);
}

describe('VirtualizedItemList row entry (需求 9.7)', () => {
  it('increments listEpoch on filter/search and removal, not on scroll or selection', () => {
    const { rerenderWith } = renderList({ count: 300 });
    expect(epoch()).toBe(0);

    rerenderWith({ count: 120, viewportKey: 'search-foo' });
    expect(epoch()).toBe(1);

    // 排除或清理：数量变化
    rerenderWith({ count: 119, viewportKey: 'search-foo' });
    expect(epoch()).toBe(2);

    // 勾选状态变化不影响可见集合
    rerenderWith({ count: 119, viewportKey: 'search-foo', allBulkSelected: true });
    expect(epoch()).toBe(2);

    act(() => setScrollTop(list(), 2000));
    expect(epoch()).toBe(2);
  });

  it('marks only rows in the viewport at epoch change, at most 8, staggered by 18 ms', () => {
    const { rerenderWith } = renderList({ count: 300 });
    expect(enteringRows()).toHaveLength(0);

    rerenderWith({ count: 200, viewportKey: 'filter-cache' });
    const entering = enteringRows();
    expect(entering).toHaveLength(ROW_ENTER_MAX);
    // 渲染的行（含 overscan）多于进入动画的行
    expect(list().querySelectorAll('.virtual-row').length).toBeGreaterThan(ROW_ENTER_MAX);
    entering.forEach((row, position) => {
      expect(row.style.getPropertyValue('--row-enter-delay')).toBe(`${position * ROW_ENTER_STAGGER_MS}ms`);
    });
  });

  it('never marks rows mounted later by scrolling', () => {
    const { rerenderWith } = renderList({ count: 300 });
    rerenderWith({ count: 250, viewportKey: 'filter-logs' });
    const enteredIndexes = new Set(
      enteringRows().map((row) => row.querySelector('[data-row-index]')?.getAttribute('data-row-index') ?? 'header'),
    );

    act(() => setScrollTop(list(), 5000));
    const scrolledIn = Array.from(list().querySelectorAll<HTMLElement>('[data-row-index]')).filter(
      (row) => Number(row.getAttribute('data-row-index')) > 60,
    );
    expect(scrolledIn.length).toBeGreaterThan(0);
    for (const row of scrolledIn) {
      expect(row.parentElement?.hasAttribute('data-enter')).toBe(false);
      expect(enteredIndexes.has(row.getAttribute('data-row-index') ?? '')).toBe(false);
    }
  });
});

describe('captureVisibleRowKeys', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ key: `r${i}` }));
  const measurements = rows.map((_, i) => ({ index: i, start: i * 50, end: (i + 1) * 50 }));

  it('returns rows intersecting the viewport in order, capped at 8', () => {
    const order = captureVisibleRowKeys(rows, measurements, 125, 200);
    expect([...order.entries()]).toEqual([
      ['r2', 0],
      ['r3', 1],
      ['r4', 2],
      ['r5', 3],
      ['r6', 4],
    ]);
    expect(captureVisibleRowKeys(rows, measurements, 0, 2000).size).toBe(ROW_ENTER_MAX);
  });

  it('returns nothing for an unmeasured viewport', () => {
    expect(captureVisibleRowKeys(rows, measurements, 0, 0).size).toBe(0);
  });
});

describe('listSignatureOf', () => {
  it('ignores selection but tracks counts and viewport key', () => {
    const base = listSignatureOf('k', 3, groupsFor(3));
    expect(listSignatureOf('k', 3, groupsFor(3, true))).toBe(base);
    expect(listSignatureOf('k', 2, groupsFor(2))).not.toBe(base);
    expect(listSignatureOf('k2', 3, groupsFor(3))).not.toBe(base);
  });
});

describe('VirtualizedItemList row exit overlay (需求 9.8)', () => {
  const exitClones = () => Array.from(list().querySelectorAll<HTMLElement>('.row-exit-layer > .virtual-row[data-exit]'));

  afterEach(() => {
    vi.useRealTimers();
  });

  it('clones removed visible rows into an inert overlay while the list drops them immediately', () => {
    const { rerenderWith } = renderList({ count: 300 });
    rerenderWith({ count: 300, removed: [2, 3] });

    const clones = exitClones();
    expect(clones.map((c) => c.dataset.exitItemId)).toEqual(['item-2', 'item-3']);
    const layer = screen.getByTestId('row-exit-layer');
    expect(layer.getAttribute('aria-hidden')).toBe('true');
    expect(layer.hasAttribute('inert')).toBe(true);
    // 克隆不带测试标识；真实列表已不含被移除的条目
    const liveIds = screen.getAllByTestId('scan-item-row').map((row) => row.getAttribute('data-item-id'));
    expect(liveIds).not.toContain('item-2');
    expect(liveIds).not.toContain('item-3');
    expect(clones[0].querySelector('[data-testid]')).toBeNull();
  });

  it('removes each clone on animationend and the layer once empty', () => {
    const { rerenderWith } = renderList({ count: 300 });
    rerenderWith({ count: 300, removed: [1, 4] });
    const [first, second] = exitClones();

    fireEvent.animationEnd(first.firstElementChild!);
    expect(exitClones()).toEqual([second]);
    fireEvent.animationEnd(second.firstElementChild!);
    expect(screen.queryByTestId('row-exit-layer')).toBeNull();
  });

  it('removes clones after the fallback timeout', () => {
    vi.useFakeTimers();
    const { rerenderWith } = renderList({ count: 300 });
    rerenderWith({ count: 300, removed: [0] });
    expect(exitClones()).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(motionDuration('exit') + 49);
    });
    expect(exitClones()).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('row-exit-layer')).toBeNull();
  });

  it('plays no exit on viewportKey change or scroll', () => {
    const { rerenderWith } = renderList({ count: 300 });
    act(() => setScrollTop(list(), 3000));
    expect(screen.queryByTestId('row-exit-layer')).toBeNull();

    rerenderWith({ count: 300, removed: [2, 3], viewportKey: 'filter-cache' });
    expect(screen.queryByTestId('row-exit-layer')).toBeNull();
  });
});

describe('row actions (11.9, 11.10)', () => {
  it('keeps the reveal and more buttons in the DOM, tab order and accessibility tree', () => {
    renderList({ count: 3 });
    const row = screen.getAllByTestId('scan-item-row')[0];
    const actions = row.querySelector<HTMLElement>('.row-actions');
    expect(actions).not.toBeNull();

    for (const testId of ['item-reveal-btn', 'item-more-btn']) {
      const button = actions!.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
      expect(button, testId).not.toBeNull();
      expect(button!.tabIndex).toBe(0);
      expect(button).not.toHaveAttribute('aria-hidden');
      expect(button).toHaveAccessibleName();
      button!.focus();
      expect(document.activeElement).toBe(button);
      expect(row.matches(':focus-within')).toBe(true);
    }
    expect(actions).not.toHaveAttribute('hidden');
    expect(actions!.style.visibility).toBe('');
    expect(actions!.style.display).toBe('');
  });

  it('marks selected rows with is-selected so their actions stay visible', () => {
    const { container } = render(
      <VirtualizedItemList
        header={<div />}
        groups={groupsFor(1)}
        total={1}
        pageItems={new Map([[0, { items: [{ ...makeItem(0), selected: true }], selectionRevision: 0 }]])}
        selectionRevision={0}
        onRequestPage={noop}
        onToggleItem={noop}
        onToggleSection={noop}
        onExcludeItem={noop}
        onRevealItem={noop}
        onCopyPath={noop}
        onInspectFullTitle={noop}
        isBusy={false}
        platform="macos"
        hasActiveFilters={false}
        excludedCount={0}
        onResetFilters={noop}
        onRescan={noop}
        onOpenExcluded={noop}
        viewportKey="all"
      />,
    );
    const row = container.querySelector('[data-testid="scan-item-row"]');
    expect(row).toHaveClass('is-selected', 'selected-recommended');
  });

  it('omits duplicated toggle/reveal actions from the row more menu and only shows full-title action when inline button is absent', () => {
    const shortItem = makeItem(0);
    const longItem = { ...makeItem(1), sessionTitle: 'A long session title shown via inline button' };
    render(
      <VirtualizedItemList
        header={<div />}
        groups={groupsFor(2)}
        total={2}
        pageItems={new Map([[0, { items: [shortItem, longItem], selectionRevision: 0 }]])}
        selectionRevision={0}
        onRequestPage={noop}
        onToggleItem={noop}
        onToggleSection={noop}
        onExcludeItem={noop}
        onRevealItem={noop}
        onCopyPath={noop}
        onInspectFullTitle={noop}
        isBusy={false}
        platform="macos"
        hasActiveFilters={false}
        excludedCount={0}
        onResetFilters={noop}
        onRescan={noop}
        onOpenExcluded={noop}
        viewportKey="all"
      />,
    );

    const moreButtons = screen.getAllByTestId('item-more-btn');
    fireEvent.click(moreButtons[0]);
    const shortMenu = screen.getByTestId('item-context-menu');
    expect(shortMenu).toHaveTextContent('查看完整标题与详情');
    expect(shortMenu).toHaveTextContent('排除此项');
    expect(shortMenu).toHaveTextContent('复制完整路径');
    expect(shortMenu).not.toHaveTextContent('勾选此条目');
    expect(shortMenu).not.toHaveTextContent('在 Finder 中显示');

    fireEvent.click(moreButtons[1]);
    const longMenu = screen.getByTestId('item-context-menu');
    expect(longMenu).not.toHaveTextContent('查看完整标题与详情');
    expect(longMenu).toHaveTextContent('排除此项');
    expect(longMenu).toHaveTextContent('复制完整路径');
  });
});

describe('VirtualizedItemList project grouping', () => {
  it('renders project headers with group-select checkbox, locks protected projects, and never shows the workspace path (AICL-69)', () => {
    const onToggleProjectGroup = vi.fn();
    const projectGroups: ProjectItemGroupDTO[] = [
      {
        projectId: 'workspace:/Users/me/work/app',
        name: 'app',
        workspacePath: '/Users/me/work/app',
        itemCount: 2,
        totalBytes: 4096,
        bulkSelectableCount: 1,
        individualOnlyCount: 1,
        allBulkSelected: false,
        isProtected: false,
      },
      {
        projectId: 'workspace:/Users/me/personal/app',
        name: 'app',
        workspacePath: '/Users/me/personal/app',
        itemCount: 1,
        totalBytes: 2048,
        bulkSelectableCount: 0,
        individualOnlyCount: 0,
        allBulkSelected: false,
        isProtected: true,
      },
    ];

    render(
      <VirtualizedItemList
        header={<div />}
        groups={groupsFor(3)}
        projectGroups={projectGroups}
        total={3}
        pageItems={new Map([[0, { items: [makeItem(0), makeItem(1), makeItem(2)], selectionRevision: 0 }]])}
        selectionRevision={0}
        onRequestPage={noop}
        onToggleItem={noop}
        onToggleSection={noop}
        onToggleProjectGroup={onToggleProjectGroup}
        onExcludeItem={noop}
        onRevealItem={noop}
        onCopyPath={noop}
        onInspectFullTitle={noop}
        isBusy={false}
        platform="macos"
        hasActiveFilters={false}
        excludedCount={0}
        onResetFilters={noop}
        onRescan={noop}
        onOpenExcluded={noop}
        viewportKey="sessions-project"
      />,
    );

    const headers = screen.getAllByTestId('project-group-header');
    expect(headers).toHaveLength(2);
    expect(headers[0]).toHaveTextContent('app');
    // AICL-69：头部不再展示工作区路径（重名也不展示），完整路径保留在标题 title 提示里
    expect(headers[0]).not.toHaveTextContent('~/work/app');
    expect(headers[1]).not.toHaveTextContent('~/personal/app');
    expect(screen.queryByTestId('project-header-reveal-btn')).toBeNull();
    expect(headers[1]).toHaveTextContent('已保护');

    // 复选框承担组全选职责（AICL-48 移除「全选本组」按钮）：可批量组可用，受保护组显示锁定徽标
    const toggles = screen.getAllByTestId('project-group-toggle');
    expect(toggles).toHaveLength(1);
    expect(toggles[0]).toBeEnabled();
    expect(screen.getByTestId('project-group-locked')).toBeInTheDocument();
    expect(screen.queryByTestId('project-group-select-all-btn')).toBeNull();

    // 跳过提示是状态徽标（非按钮），两组各有 1 项不可批量勾选
    expect(headers[0]).toHaveTextContent('批量跳过 1 项');
    expect(headers[1]).toHaveTextContent('批量跳过 1 项');
    for (const header of headers) {
      // 体积列固定为右侧最后一列，不随左侧元素漂移
      expect(header.querySelector('.project-header-right')?.lastElementChild).toHaveClass('project-header-size');
    }

    fireEvent.click(toggles[0]);
    expect(onToggleProjectGroup).toHaveBeenCalledWith('workspace:/Users/me/work/app');

    // listSignatureOf ignores allBulkSelected changes
    const toggled = [{ ...projectGroups[0], allBulkSelected: true }, projectGroups[1]];
    expect(listSignatureOf('k', 2, groupsFor(2), toggled)).toBe(listSignatureOf('k', 2, groupsFor(2), projectGroups));
  });

  it('opens the workspace folder from the header folder icon (AICL-69)', () => {
    const onRevealWorkspace = vi.fn();
    const projectGroups: ProjectItemGroupDTO[] = [
      {
        projectId: 'workspace:/Users/me/work/app',
        name: 'app',
        workspacePath: '/Users/me/work/app',
        itemCount: 1,
        totalBytes: 2048,
        bulkSelectableCount: 1,
        individualOnlyCount: 0,
        allBulkSelected: false,
        isProtected: false,
      },
      {
        projectId: 'workspace:/no-workspace',
        name: 'local',
        itemCount: 1,
        totalBytes: 1024,
        bulkSelectableCount: 1,
        individualOnlyCount: 0,
        allBulkSelected: false,
        isProtected: false,
      },
    ];
    render(
      <VirtualizedItemList
        header={<div />}
        groups={groupsFor(2)}
        projectGroups={projectGroups}
        total={2}
        pageItems={new Map([[0, { items: [makeItem(0), makeItem(1)], selectionRevision: 0 }]])}
        selectionRevision={0}
        onRequestPage={noop}
        onToggleItem={noop}
        onToggleSection={noop}
        onToggleProjectGroup={noop}
        onExcludeItem={noop}
        onRevealItem={noop}
        onRevealWorkspace={onRevealWorkspace}
        onCopyPath={noop}
        onInspectFullTitle={noop}
        isBusy={false}
        platform="macos"
        hasActiveFilters={false}
        excludedCount={0}
        onResetFilters={noop}
        onRescan={noop}
        onOpenExcluded={noop}
        viewportKey="sessions-project"
      />,
    );

    const headers = screen.getAllByTestId('project-group-header');
    const revealBtn = screen.getByTestId('project-header-reveal-btn');
    expect(revealBtn.querySelector('svg')).toBeInTheDocument();
    // 无 workspacePath 的分组退化为纯图标，不渲染按钮
    expect(headers[1].querySelector('[data-testid="project-header-reveal-btn"]')).toBeNull();

    fireEvent.click(revealBtn);
    expect(onRevealWorkspace).toHaveBeenCalledWith('/Users/me/work/app');
  });

  it('keeps a compact exclude action in a fixed slot so the size column stays aligned (AICL-48)', () => {
    const onExcludeProjectGroup = vi.fn();
    const projectGroups: ProjectItemGroupDTO[] = [
      {
        projectId: 'workspace:/Users/me/work/app',
        name: 'app',
        workspacePath: '/Users/me/work/app',
        itemCount: 1,
        totalBytes: 2048,
        bulkSelectableCount: 1,
        individualOnlyCount: 0,
        allBulkSelected: false,
        isProtected: false,
      },
    ];
    const element = (withExclude: boolean) => (
      <VirtualizedItemList
        header={<div />}
        groups={groupsFor(1)}
        projectGroups={projectGroups}
        total={1}
        pageItems={new Map([[0, { items: [makeItem(0)], selectionRevision: 0 }]])}
        selectionRevision={0}
        onRequestPage={noop}
        onToggleItem={noop}
        onToggleSection={noop}
        onToggleProjectGroup={noop}
        onExcludeProjectGroup={withExclude ? onExcludeProjectGroup : undefined}
        onExcludeItem={noop}
        onRevealItem={noop}
        onCopyPath={noop}
        onInspectFullTitle={noop}
        isBusy={false}
        platform="macos"
        hasActiveFilters={false}
        excludedCount={0}
        onResetFilters={noop}
        onRescan={noop}
        onOpenExcluded={noop}
        viewportKey="sessions-project"
      />
    );

    const { rerender } = render(element(true));
    const header = screen.getByTestId('project-group-header');
    const excludeBtn = screen.getByTestId('project-group-exclude-btn');
    expect(excludeBtn).toHaveAttribute('aria-label', '排除整个项目会话');
    expect(header.querySelector('.project-header-right')?.lastElementChild).toHaveClass('project-header-size');
    fireEvent.click(excludeBtn);
    expect(onExcludeProjectGroup).toHaveBeenCalledWith('workspace:/Users/me/work/app', 'app');

    // 项目视图（无 onExcludeProjectGroup）下操作位由等宽占位补齐，体积列仍成列
    rerender(element(false));
    expect(screen.queryByTestId('project-group-exclude-btn')).toBeNull();
    expect(screen.getByTestId('project-group-header').querySelector('.project-header-right')?.lastElementChild).toHaveClass(
      'project-header-size',
    );
  });

  it('collapses and re-expands a project group on toggle click, hiding/restoring its item rows', () => {
    const projectGroups: ProjectItemGroupDTO[] = [
      {
        projectId: 'workspace:/Users/me/work/app',
        name: 'app',
        workspacePath: '/Users/me/work/app',
        itemCount: 2,
        totalBytes: 4096,
        bulkSelectableCount: 2,
        individualOnlyCount: 0,
        allBulkSelected: false,
        isProtected: false,
      },
    ];

    render(
      <VirtualizedItemList
        header={<div />}
        groups={groupsFor(2)}
        projectGroups={projectGroups}
        total={2}
        pageItems={new Map([[0, { items: [makeItem(0), makeItem(1)], selectionRevision: 0 }]])}
        selectionRevision={0}
        onRequestPage={noop}
        onToggleItem={noop}
        onToggleSection={noop}
        onToggleProjectGroup={noop}
        onExcludeItem={noop}
        onRevealItem={noop}
        onCopyPath={noop}
        onInspectFullTitle={noop}
        isBusy={false}
        platform="macos"
        hasActiveFilters={false}
        excludedCount={0}
        onResetFilters={noop}
        onRescan={noop}
        onOpenExcluded={noop}
        viewportKey="sessions-project"
      />,
    );

    const header = screen.getByTestId('project-group-header');
    expect(header).toHaveAttribute('data-collapsed', 'false');
    expect(screen.getAllByTestId('scan-item-row')).toHaveLength(2);

    const toggle = screen.getByTestId('project-group-collapse-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(toggle);
    expect(header).toHaveAttribute('data-collapsed', 'true');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByTestId('scan-item-row')).toHaveLength(0);
    // 复选框等批量入口仍可见，折叠不影响批量选择
    expect(screen.getByTestId('project-group-toggle')).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(header).toHaveAttribute('data-collapsed', 'false');
    expect(screen.getAllByTestId('scan-item-row')).toHaveLength(2);
  });
});
