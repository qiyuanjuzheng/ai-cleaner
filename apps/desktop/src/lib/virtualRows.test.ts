import { describe, expect, it } from 'vitest';
import {
  applyItemToggle,
  areItemGroupsEqual,
  areProjectGroupsEqual,
  buildVirtualRows,
  computeNeededPages,
  ITEMS_PAGE_SIZE,
  type ItemPage,
} from './virtualRows';
import type { CleanableItemDTO, ItemGroupDTO, ProjectItemGroupDTO } from '../rpc/types';

describe('virtualRows for 5,000+ items', () => {
  const largeGroups: ItemGroupDTO[] = [
    { recommendation: 'recommended', itemCount: 3_200, totalBytes: 320_000_000, allBulkSelected: false },
    { recommendation: 'reviewSuggested', itemCount: 2_100, totalBytes: 210_000_000, allBulkSelected: false },
    { recommendation: 'notRecommended', itemCount: 200, totalBytes: 40_000_000, allBulkSelected: false },
  ];

  it('builds flat row descriptors for 5,500 items with section headers and boundary flags', () => {
    const rows = buildVirtualRows(largeGroups);
    expect(rows).toHaveLength(5_500 + 3);
    expect(rows[0]).toMatchObject({ kind: 'sectionHeader', recommendation: 'recommended', itemCount: 3_200 });
    expect(rows[1]).toMatchObject({ kind: 'item', globalItemIndex: 0, isFirstInSection: true, isLastInSection: false });
    expect(rows[3_200]).toMatchObject({ kind: 'item', globalItemIndex: 3_199, isFirstInSection: false, isLastInSection: true });
    expect(rows[3_201]).toMatchObject({ kind: 'sectionHeader', recommendation: 'reviewSuggested' });
    expect(rows[rows.length - 1]).toMatchObject({ kind: 'item', globalItemIndex: 5_499, isLastInSection: true });
  });

  it('builds project header descriptors when projectGroups are supplied', () => {
    const projectGroups: ProjectItemGroupDTO[] = [
      {
        projectId: 'workspace:/Users/test/alpha',
        name: 'alpha',
        workspacePath: '/Users/test/alpha',
        itemCount: 2,
        totalBytes: 8192,
        bulkSelectableCount: 2,
        individualOnlyCount: 0,
        allBulkSelected: false,
        isProtected: false,
      },
      {
        projectId: 'unidentified',
        name: '未识别项目',
        itemCount: 1,
        totalBytes: 1024,
        bulkSelectableCount: 1,
        individualOnlyCount: 0,
        allBulkSelected: true,
        isProtected: false,
      },
    ];
    const rows = buildVirtualRows(largeGroups, projectGroups);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ kind: 'projectHeader', projectId: 'workspace:/Users/test/alpha', name: 'alpha', itemCount: 2, isCollapsed: false });
    expect(rows[1]).toMatchObject({ kind: 'item', globalItemIndex: 0, projectId: 'workspace:/Users/test/alpha', isFirstInSection: true, isLastInSection: false });
    expect(rows[2]).toMatchObject({ kind: 'item', globalItemIndex: 1, projectId: 'workspace:/Users/test/alpha', isFirstInSection: false, isLastInSection: true });
    expect(rows[3]).toMatchObject({ kind: 'projectHeader', projectId: 'unidentified', name: '未识别项目', allBulkSelected: true, isCollapsed: false });
    expect(rows[4]).toMatchObject({ kind: 'item', globalItemIndex: 2, projectId: 'unidentified', isFirstInSection: true, isLastInSection: true });
  });

  it('collapses a project group: hides its item rows but keeps its header, and preserves globalItemIndex for later groups', () => {
    const projectGroups: ProjectItemGroupDTO[] = [
      {
        projectId: 'workspace:/Users/test/alpha',
        name: 'alpha',
        workspacePath: '/Users/test/alpha',
        itemCount: 2,
        totalBytes: 8192,
        bulkSelectableCount: 2,
        individualOnlyCount: 0,
        allBulkSelected: false,
        isProtected: false,
      },
      {
        projectId: 'unidentified',
        name: '未识别项目',
        itemCount: 1,
        totalBytes: 1024,
        bulkSelectableCount: 1,
        individualOnlyCount: 0,
        allBulkSelected: true,
        isProtected: false,
      },
    ];
    const collapsed = new Set(['workspace:/Users/test/alpha']);
    const rows = buildVirtualRows(largeGroups, projectGroups, collapsed);
    // alpha 分组头部保留，但不再输出它的两条条目行；unidentified 分组仍完整展开。
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ kind: 'projectHeader', projectId: 'workspace:/Users/test/alpha', isCollapsed: true });
    expect(rows[1]).toMatchObject({ kind: 'projectHeader', projectId: 'unidentified', isCollapsed: false });
    // globalItemIndex 延续了 alpha 隐藏掉的 2 条，所以 unidentified 的条目仍从 2 开始。
    expect(rows[2]).toMatchObject({ kind: 'item', globalItemIndex: 2, projectId: 'unidentified' });

    // Collapsing a large project must still fetch the actual page of the following project's item.
    const largeCollapsed = buildVirtualRows(largeGroups, [
      { ...projectGroups[0], itemCount: 2 * ITEMS_PAGE_SIZE },
      projectGroups[1],
    ], collapsed);
    expect(computeNeededPages(largeCollapsed, 0, 2, 401)).toEqual([2]);

    const collapsedBetweenVisibleItems = buildVirtualRows(largeGroups, [
      { ...projectGroups[0], projectId: 'workspace:/Users/test/before', itemCount: 1 },
      { ...projectGroups[0], itemCount: 4000 },
      projectGroups[1],
    ], collapsed);
    expect(computeNeededPages(collapsedBetweenVisibleItems, 0, 4, 4002)).toEqual([0, 20]);
  });

  it('prioritizes visible pages over overscan and prefetch pages', () => {
    const rows = buildVirtualRows(largeGroups);

    // The viewport starts on page 1, with some buffered rows from page 0.
    expect(computeNeededPages(rows, 194, 220, 5500, 201)).toEqual([1, 0, 2]);
    expect(computeNeededPages(rows, 2501, 2530, 5500)).toEqual([12, 13]);
    expect(computeNeededPages(rows, rows.length - 20, rows.length - 1, 5500)).toEqual([27]);
  });
});

describe('applyItemToggle and group structural equality', () => {
  const itemA = { id: 'a', selected: false } as CleanableItemDTO;
  const itemB = { id: 'b', selected: false } as CleanableItemDTO;
  const itemC = { id: 'c', selected: true } as CleanableItemDTO;

  it('patches only the toggled item across consecutive revisions while preserving sibling references', () => {
    const page1Items = [itemC];
    const initial: ReadonlyMap<number, ItemPage> = new Map([
      [0, { items: [itemA, itemB], selectionRevision: 0 }],
      [1, { items: page1Items, selectionRevision: 0 }],
    ]);

    const rev1 = applyItemToggle(initial, 'a', 0, 1);
    expect(rev1.get(0)?.selectionRevision).toBe(1);
    expect(rev1.get(0)?.items[0].selected).toBe(true);
    expect(rev1.get(0)?.items[1]).toBe(itemB);
    expect(rev1.get(1)?.items).toBe(page1Items);
    expect(rev1.get(1)?.selectionRevision).toBe(1);

    // Rapid second toggle on the same item flips true -> false based on current state
    const rev2 = applyItemToggle(rev1, 'a', 1, 2);
    expect(rev2.get(0)?.items[0].selected).toBe(false);
    expect(rev2.get(0)?.items[1]).toBe(itemB);

    // Risk confirmation sets explicit selected = true
    const rev3 = applyItemToggle(rev2, 'b', 2, 3, true);
    expect(rev3.get(0)?.items[1].selected).toBe(true);

    // Mismatched revision returns the exact original map reference
    expect(applyItemToggle(rev3, 'a', 1, 2)).toBe(rev3);
  });

  it('compares item and project group summaries structurally', () => {
    const g1: ItemGroupDTO[] = [
      { recommendation: 'recommended', itemCount: 58, totalBytes: 1000, allBulkSelected: false },
    ];
    const g2: ItemGroupDTO[] = [
      { recommendation: 'recommended', itemCount: 58, totalBytes: 1000, allBulkSelected: false },
    ];
    const g3: ItemGroupDTO[] = [
      { recommendation: 'recommended', itemCount: 58, totalBytes: 1000, allBulkSelected: true },
    ];
    expect(areItemGroupsEqual(g1, g2)).toBe(true);
    expect(areItemGroupsEqual(g1, g3)).toBe(false);

    const p1: ProjectItemGroupDTO[] = [
      {
        projectId: 'p',
        name: 'proj',
        workspacePath: '/proj',
        itemCount: 3,
        totalBytes: 300,
        bulkSelectableCount: 3,
        individualOnlyCount: 0,
        allBulkSelected: false,
        selectedCount: 1,
        isProtected: false,
      },
    ];
    const p2 = [{ ...p1[0] }];
    const p3 = [{ ...p1[0], selectedCount: 2 }];
    expect(areProjectGroupsEqual(p1, p2)).toBe(true);
    expect(areProjectGroupsEqual(p1, p3)).toBe(false);
    expect(areProjectGroupsEqual(undefined, undefined)).toBe(true);
    expect(areProjectGroupsEqual(p1, undefined)).toBe(false);
  });
});
