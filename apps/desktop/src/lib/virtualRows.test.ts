import { describe, expect, it } from 'vitest';
import { buildVirtualRows, computeNeededPages, ITEMS_PAGE_SIZE } from './virtualRows';
import type { ItemGroupDTO, ProjectItemGroupDTO } from '../rpc/types';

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
    expect(computeNeededPages(largeCollapsed, 0, 2, new Set(), new Set())).toEqual([2]);
  });

  it('computes visible and prefetch pages without duplicating loaded or in-flight pages', () => {
    const rows = buildVirtualRows(largeGroups);
    const loaded = new Set<number>([0]);
    const inFlight = new Set<number>([1]);

    // Visible around global index 0..30 => pages 0 and 1 already handled
    expect(computeNeededPages(rows, 0, 30, loaded, inFlight, ITEMS_PAGE_SIZE)).toEqual([]);

    // Scrolled to middle around item ~2500 (page 12, prefetch page 13)
    const middleNeeded = computeNeededPages(rows, 2_501, 2_530, loaded, inFlight, ITEMS_PAGE_SIZE);
    expect(middleNeeded).toEqual([12, 13]);

    // Near end of list (item 5499 => page 27, no page 28)
    const endNeeded = computeNeededPages(rows, rows.length - 20, rows.length - 1, loaded, inFlight, ITEMS_PAGE_SIZE);
    expect(endNeeded).toEqual([27]);
  });
});
