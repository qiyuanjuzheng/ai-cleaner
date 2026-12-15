import type { Virtualizer } from '@tanstack/react-virtual';
import type { CleanableItemDTO, CleanupRecommendation, ItemGroupDTO, ProjectItemGroupDTO } from '../rpc/types';

export const ITEMS_PAGE_SIZE = 200;

export function observeNonEmptyRect(
  instance: Virtualizer<HTMLDivElement, Element>,
  cb: (rect: { width: number; height: number }) => void
): (() => void) | void {
  const el = instance.scrollElement;
  if (!el) return;
  const emit = () => {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      cb({ width: rect.width, height: rect.height });
    }
  };
  emit();
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(emit);
  observer.observe(el);
  return () => observer.disconnect();
}

export interface ItemPage {
  items: CleanableItemDTO[];
  selectionRevision: number;
}

export function applyItemToggle(
  pages: ReadonlyMap<number, ItemPage>,
  targetId: string,
  previousRevision: number,
  selectionRevision: number,
  nextSelected?: boolean,
): ReadonlyMap<number, ItemPage> {
  let changed = false;
  const updated = new Map(pages);
  for (const [index, page] of pages) {
    if (page.selectionRevision !== previousRevision) continue;
    changed = true;
    const itemIndex = page.items.findIndex((item) => item.id === targetId);
    const items = page.items;
    if (itemIndex === -1) {
      updated.set(index, { items, selectionRevision });
      continue;
    }
    const currentItem = items[itemIndex];
    const selected = nextSelected ?? !currentItem.selected;
    const updatedItems = items.slice();
    updatedItems[itemIndex] =
      currentItem.selected === selected ? currentItem : { ...currentItem, selected };
    updated.set(index, { items: updatedItems, selectionRevision });
  }
  return changed ? updated : pages;
}

export function areItemGroupsEqual(a: readonly ItemGroupDTO[], b: readonly ItemGroupDTO[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].recommendation !== b[i].recommendation ||
      a[i].itemCount !== b[i].itemCount ||
      a[i].totalBytes !== b[i].totalBytes ||
      a[i].allBulkSelected !== b[i].allBulkSelected
    ) {
      return false;
    }
  }
  return true;
}

export function areProjectGroupsEqual(
  a: readonly ProjectItemGroupDTO[] | undefined,
  b: readonly ProjectItemGroupDTO[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].projectId !== b[i].projectId ||
      a[i].name !== b[i].name ||
      a[i].workspacePath !== b[i].workspacePath ||
      a[i].itemCount !== b[i].itemCount ||
      a[i].totalBytes !== b[i].totalBytes ||
      a[i].bulkSelectableCount !== b[i].bulkSelectableCount ||
      a[i].individualOnlyCount !== b[i].individualOnlyCount ||
      a[i].allBulkSelected !== b[i].allBulkSelected ||
      a[i].selectedCount !== b[i].selectedCount ||
      a[i].isProtected !== b[i].isProtected
    ) {
      return false;
    }
  }
  return true;
}

export type VirtualRowDescriptor =
  | {
      kind: 'sectionHeader';
      key: string;
      recommendation: CleanupRecommendation;
      itemCount: number;
      totalBytes: number;
      allBulkSelected: boolean;
    }
  | {
      kind: 'projectHeader';
      key: string;
      projectId: string;
      name: string;
      workspacePath?: string;
      itemCount: number;
      totalBytes: number;
      bulkSelectableCount: number;
      allBulkSelected: boolean;
      selectedCount: number;
      isProtected: boolean;
      isCollapsed: boolean;
    }
  | {
      kind: 'item';
      key: string;
      globalItemIndex: number;
      recommendation?: CleanupRecommendation;
      projectId?: string;
      isFirstInSection: boolean;
      isLastInSection: boolean;
    };

/**
 * Builds the complete flat row model (section/project headers + indexed item placeholders)
 * from `items.query`'s `groups[]` or `projectGroups[]`. Item pages load lazily and only the
 * visible portion and its buffer mount in the DOM.
 *
 * `collapsedProjectIds` hides a project's item rows (header row stays, with `isCollapsed: true`)
 * without shifting other groups' `globalItemIndex`, so re-expanding fetches pages normally.
 */
export function buildVirtualRows(
  groups: ItemGroupDTO[],
  projectGroups?: ProjectItemGroupDTO[],
  collapsedProjectIds?: ReadonlySet<string>
): VirtualRowDescriptor[] {
  const rows: VirtualRowDescriptor[] = [];
  let itemIndex = 0;

  if (projectGroups) {
    for (const group of projectGroups) {
      if (group.itemCount <= 0) continue;
      const isCollapsed = collapsedProjectIds?.has(group.projectId) ?? false;
      rows.push({
        kind: 'projectHeader',
        key: `project-${group.projectId}`,
        projectId: group.projectId,
        name: group.name,
        workspacePath: group.workspacePath,
        itemCount: group.itemCount,
        totalBytes: group.totalBytes,
        bulkSelectableCount: group.bulkSelectableCount,
        allBulkSelected: group.allBulkSelected,
        selectedCount: group.selectedCount ?? (group.allBulkSelected ? group.bulkSelectableCount : 0),
        isProtected: group.isProtected,
        isCollapsed,
      });

      if (isCollapsed) {
        // 折叠的分组不渲染条目行，但 globalItemIndex 仍按完整顺序前进，
        // 保持分页（pageItems）下标与后续分组对齐；展开后按常规懒加载拉取。
        itemIndex += group.itemCount;
        continue;
      }

      for (let i = 0; i < group.itemCount; i += 1) {
        rows.push({
          kind: 'item',
          key: `item-${itemIndex}`,
          globalItemIndex: itemIndex,
          projectId: group.projectId,
          isFirstInSection: i === 0,
          isLastInSection: i === group.itemCount - 1,
        });
        itemIndex += 1;
      }
    }
    return rows;
  }

  for (const group of groups) {
    if (group.itemCount <= 0) continue;
    rows.push({
      kind: 'sectionHeader',
      key: `section-${group.recommendation}`,
      recommendation: group.recommendation,
      itemCount: group.itemCount,
      totalBytes: group.totalBytes,
      allBulkSelected: group.allBulkSelected,
    });

    for (let i = 0; i < group.itemCount; i += 1) {
      rows.push({
        kind: 'item',
        key: `item-${itemIndex}`,
        globalItemIndex: itemIndex,
        recommendation: group.recommendation,
        isFirstInSection: i === 0,
        isLastInSection: i === group.itemCount - 1,
      });
      itemIndex += 1;
    }
  }

  return rows;
}

/** Finds pages in the rendered window and prefetches one page ahead. */
export function computeNeededPages(
  rows: VirtualRowDescriptor[],
  startRow: number,
  endRow: number,
  totalItems: number,
  firstVisibleRow: number = startRow,
): number[] {
  const pages = new Set<number>();
  let lastPage = -1;
  const collect = (start: number, end: number) => {
    for (let index = start; index <= end; index += 1) {
      const row = rows[index];
      if (row?.kind !== 'item') continue;
      const page = Math.floor(row.globalItemIndex / ITEMS_PAGE_SIZE);
      pages.add(page);
      lastPage = Math.max(lastPage, page);
    }
  };

  // Prioritize visible rows over the buffer above them. Collapsed projects can leave gaps
  // between consecutive visible page indices, so request only the pages we can render.
  collect(firstVisibleRow, endRow);
  collect(startRow, firstVisibleRow - 1);
  if (lastPage >= 0 && (lastPage + 1) * ITEMS_PAGE_SIZE < totalItems) {
    pages.add(lastPage + 1);
  }
  return [...pages];
}
