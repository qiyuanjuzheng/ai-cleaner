import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  EyeOff,
  FileText,
  Folder,
  FolderOpen,
  Lock,
  MessageSquareText,
  Minus,
  MoreHorizontal,
  ShieldAlert,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { MiddleEllipsisPath } from './MiddleEllipsisPath';
import { Presence, useRetainedValue } from './Presence';
import { localizeItem, useI18n } from '../i18n';
import {
  abbreviatePath,
  categoryDisplayName,
  formatBytes,
  formatShortDateTime,
  recommendationDisplayName,
  revealActionTitle,
} from '../lib/format';
import { motionDuration } from '../lib/motion';
import { CATEGORY_COLORS, RECOMMENDATION_FILL, RECOMMENDATION_TEXT } from '../lib/theme';
import { buildVirtualRows, computeNeededPages, ITEMS_PAGE_SIZE, type ItemPage } from '../lib/virtualRows';
import type {
  CleanableItemDTO,
  CleanupRecommendation,
  ItemGroupDTO,
  PlatformKind,
  ProjectItemGroupDTO,
} from '../rpc/types';

interface VirtualizedItemListProps {
  header: ReactNode;
  groups: ItemGroupDTO[];
  projectGroups?: ProjectItemGroupDTO[];
  total: number;
  pageItems: ReadonlyMap<number, ItemPage>;
  selectionRevision: number;
  onRequestPage: (pageIndex: number, hasCurrentItems: boolean) => void;
  onToggleItem: (item: CleanableItemDTO) => void;
  onToggleSection: (recommendation: 'recommended' | 'reviewSuggested') => void;
  onToggleProjectGroup?: (projectId: string) => void;
  onExcludeProjectGroup?: (projectId: string, name: string) => void;
  onExcludeItem: (item: CleanableItemDTO) => void;
  onRevealItem: (item: CleanableItemDTO) => void;
  /** 打开项目分组的工作区目录（AICL-69：头部不再展示路径，文件夹图标承担入口）。 */
  onRevealWorkspace?: (workspacePath: string) => void;
  onCopyPath: (path: string) => void;
  onInspectFullTitle: (item: CleanableItemDTO) => void;
  isBusy: boolean;
  platform: PlatformKind;
  hasActiveFilters: boolean;
  excludedCount: number;
  onResetFilters: () => void;
  onRescan: () => void;
  onOpenExcluded: () => void;
  viewportKey: string;
}

/** 进入动画的错开间隔与行数上限（需求 9.7）。 */
export const ROW_ENTER_STAGGER_MS = 18;
export const ROW_ENTER_MAX = 8;
/** 最后一行的延迟 + --dur-enter（220 ms）+ 余量，之后清除 data-enter，复用的行不会重播。 */
const ROW_ENTER_CLEAR_MS = ROW_ENTER_STAGGER_MS * (ROW_ENTER_MAX - 1) + 220 + 120;

interface RowEnterState {
  epoch: number;
  /** 行 key → 在视口内的顺序（0 起）。 */
  order: Map<string, number>;
}

/** 可见集合签名：视图范围/筛选/搜索键加各分组的数量与大小。滚动与勾选不影响它。 */
export function listSignatureOf(
  viewportKey: string,
  total: number,
  groups: ItemGroupDTO[],
  projectGroups?: ProjectItemGroupDTO[],
): string {
  let signature = `${viewportKey}|${total}`;
  if (projectGroups) {
    for (const group of projectGroups) {
      signature += `|p:${group.projectId}:${group.itemCount}:${group.totalBytes}:${group.isProtected ? 1 : 0}`;
    }
    return signature;
  }
  for (const group of groups) {
    signature += `|${group.recommendation}:${group.itemCount}:${group.totalBytes}`;
  }
  return signature;
}

/**
 * 返回此刻与视口 [scrollTop, scrollTop + viewportHeight) 相交的前 ROW_ENTER_MAX 行的 key 与顺序。
 * 用二分查找定位首个可见行，只遍历可见的少数几行，与总行数无关。
 */
export function captureVisibleRowKeys(
  rows: ReadonlyArray<{ key: string }>,
  measurements: ReadonlyArray<{ index: number; start: number; end: number }>,
  scrollTop: number,
  viewportHeight: number,
  max: number = ROW_ENTER_MAX,
): Map<string, number> {
  const order = new Map<string, number>();
  if (viewportHeight <= 0 || measurements.length === 0) return order;
  const bottom = scrollTop + viewportHeight;
  let lo = 0;
  let hi = measurements.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (measurements[mid].end <= scrollTop) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < measurements.length && order.size < max; i += 1) {
    const m = measurements[i];
    if (m.start >= bottom) break;
    if (m.end <= scrollTop) continue;
    const row = rows[m.index];
    if (row) order.set(row.key, order.size);
  }
  return order;
}

/** 同时播放退出动画的覆盖层克隆上限（需求 9.8、13.2）。 */
export const ROW_EXIT_MAX = 12;

interface ExitRowSnapshot {
  itemId: string;
  node: HTMLElement;
}

interface ExitSnapshot {
  viewportKey: string;
  rows: ExitRowSnapshot[];
}

/**
 * 克隆 content 中位于 visibleKeys 内、且已加载真实条目（非骨架）的行容器。
 * 克隆保留 .virtual-row 的位置，去掉测试标识、进入标记与可交互性。
 */
export function snapshotExitRows(
  content: Element | null | undefined,
  visibleKeys: ReadonlyMap<string, number>,
  max: number = ROW_EXIT_MAX,
): ExitRowSnapshot[] {
  if (!content || visibleKeys.size === 0) return [];
  const rows: ExitRowSnapshot[] = [];
  for (const wrapper of Array.from(content.querySelectorAll<HTMLElement>(':scope > .virtual-row[data-row-key]'))) {
    if (rows.length >= max) break;
    if (!visibleKeys.has(wrapper.dataset.rowKey ?? '')) continue;
    const itemId = wrapper.querySelector<HTMLElement>('[data-testid="scan-item-row"]')?.dataset.itemId;
    if (!itemId) continue;
    const node = wrapper.cloneNode(true) as HTMLElement;
    node.removeAttribute('data-enter');
    node.removeAttribute('data-row-key');
    node.style.removeProperty('--row-enter-delay');
    for (const el of [node, ...Array.from(node.querySelectorAll<HTMLElement>('*'))]) {
      el.removeAttribute('data-testid');
      el.removeAttribute('data-item-id');
      el.removeAttribute('data-row-index');
      el.removeAttribute('id');
    }
    node.dataset.exitItemId = itemId;
    rows.push({ itemId, node });
  }
  return rows;
}

/**
 * 为 presentIds 中已不存在的快照行挂载退出覆盖层，返回挂载的克隆数。
 * 每个克隆在 animationend 或 fallbackMs 兜底超时后移除；层空时一并移除。
 */
export function mountExitOverlays(
  content: Element,
  snapshot: ReadonlyArray<ExitRowSnapshot>,
  presentIds: ReadonlySet<string>,
  fallbackMs: number,
): number {
  const gone = snapshot.filter((row) => !presentIds.has(row.itemId));
  if (gone.length === 0) return 0;
  let layer = content.querySelector<HTMLElement>(':scope > .row-exit-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'row-exit-layer';
    layer.setAttribute('aria-hidden', 'true');
    layer.setAttribute('inert', '');
    layer.dataset.testid = 'row-exit-layer';
    content.appendChild(layer);
  }
  const host = layer;
  for (const { node } of gone) {
    node.setAttribute('data-exit', '');
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      window.clearTimeout(timer);
      node.remove();
      if (host.childElementCount === 0) host.remove();
    };
    const timer = window.setTimeout(remove, fallbackMs);
    // 只认行卡片自身的退出动画结束，忽略克隆内部其他动画冒泡上来的事件。
    node.addEventListener('animationend', (event) => {
      if ((event.target as Element | null)?.parentElement === node) remove();
    });
    host.appendChild(node);
  }
  return gone.length;
}

interface ContextMenuState {
  item: CleanableItemDTO;
  x: number;
  y: number;
}

function isLongOrSessionTitle(item: CleanableItemDTO, displayTitle?: string): boolean {
  const title = displayTitle ?? item.preferredTitle;
  return Boolean(item.sessionTitle) || title.length > 42;
}

export function VirtualizedItemList({
  header,
  groups,
  projectGroups,
  total,
  pageItems,
  selectionRevision,
  onRequestPage,
  onToggleItem,
  onToggleSection,
  onToggleProjectGroup,
  onExcludeProjectGroup,
  onExcludeItem,
  onRevealItem,
  onRevealWorkspace,
  onCopyPath,
  onInspectFullTitle,
  isBusy,
  platform,
  hasActiveFilters,
  excludedCount,
  onResetFilters,
  onRescan,
  onOpenExcluded,
  viewportKey,
}: VirtualizedItemListProps) {
  const { t, locale, translator } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const shownMenu = useRetainedValue(contextMenu);

  useLayoutEffect(() => {
    const element = headerRef.current;
    if (!element) return;
    const measure = () => setHeaderHeight(element.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Set<string>>(() => new Set());
  const toggleProjectCollapse = (projectId: string) => {
    setCollapsedProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };
  // 切换视图范围/筛选时重置折叠状态，避免带着上一个列表的折叠记忆进入新视图。
  useEffect(() => {
    setCollapsedProjectIds(new Set());
  }, [viewportKey]);

  const rows = useMemo(
    () => buildVirtualRows(groups, projectGroups, collapsedProjectIds),
    [groups, projectGroups, collapsedProjectIds]
  );

  // The layout keys only change when the ordered groups or their collapse state changes.
  // Keep the virtualizer's measurement cache when a refresh only updates selection counts.
  const listSignature = useMemo(
    () => listSignatureOf(viewportKey, total, groups, projectGroups),
    [viewportKey, total, groups, projectGroups],
  );
  const rowKeys = useMemo(() => rows.map((row) => row.key), [listSignature, collapsedProjectIds]);
  const getItemKey = useCallback((index: number) => rowKeys[index], [rowKeys]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getItemKey,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      rows[index]?.kind === 'sectionHeader' || rows[index]?.kind === 'projectHeader' ? 40 : 62,
    scrollMargin: headerHeight,
    scrollPaddingStart: headerHeight,
    // Keep a buffer ahead of fast wheel and trackpad scrolls.
    overscan: 12,
  });

  // Scroll back to top when viewport scope/filter changes.
  // Layout effect so the row-enter capture below already sees the reset scroll position.
  useLayoutEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [viewportKey]);

  // listEpoch（需求 9.7）：可见集合因筛选、搜索、排除或清理而变化时递增，滚动不递增。
  // 签名只取视图范围/筛选键与各分组的数量和大小，勾选状态变化不会改变它。
  const [epochState, setEpochState] = useState({ signature: listSignature, epoch: 0 });
  if (epochState.signature !== listSignature) {
    setEpochState({ signature: listSignature, epoch: epochState.epoch + 1 });
  }
  const listEpoch = epochState.epoch;

  // 排除或清理会清空旧页，再用新结果替换。保留旧视口的行供退出动画使用。
  const lastLayout = useRef<{ viewportKey: string; rows: typeof rows; measurements: VirtualItem[] } | null>(null);
  const exitSnapshotRef = useRef<ExitSnapshot | null>(null);
  const hasPages = pageItems.size > 0;
  const snapshotSourceRef = useRef({ hasPages, signature: listSignature });
  const previousSnapshotSource = snapshotSourceRef.current;
  if (previousSnapshotSource.hasPages !== hasPages || previousSnapshotSource.signature !== listSignature) {
    snapshotSourceRef.current = { hasPages, signature: listSignature };
    const previousLayout = lastLayout.current;
    const element = scrollRef.current;
    const content = element?.querySelector(':scope > .virtual-list-content');
    if (previousLayout?.viewportKey === viewportKey && element && content?.querySelector('[data-testid="scan-item-row"]')) {
      const visibleKeys = captureVisibleRowKeys(
        previousLayout.rows,
        previousLayout.measurements,
        element.scrollTop,
        element.clientHeight,
        ROW_EXIT_MAX,
      );
      exitSnapshotRef.current = { viewportKey, rows: snapshotExitRows(content, visibleKeys) };
    }
  }

  // epoch 变化瞬间位于视口内的行（最多 ROW_ENTER_MAX 行）获得 data-enter，按序错开。
  // 之后因滚动挂载的行不在该集合内，从不播放进入动画；动画窗口结束后整体清除。
  const [rowEnter, setRowEnter] = useState<RowEnterState | null>(null);
  useLayoutEffect(() => {
    if (listEpoch === 0) return;
    const element = scrollRef.current;
    const order = element
      ? captureVisibleRowKeys(rows, virtualizer.measurementsCache, element.scrollTop, element.clientHeight)
      : new Map<string, number>();
    if (order.size === 0) {
      setRowEnter(null);
      return;
    }
    setRowEnter({ epoch: listEpoch, order });
    const timer = window.setTimeout(() => setRowEnter(null), ROW_ENTER_CLEAR_MS);
    return () => window.clearTimeout(timer);
    // 只在 epoch 变化时捕获；rows 与 measurements 在同一次渲染中已更新。
  }, [listEpoch]);

  // epoch 变化后：同一视图内此前可见、现已不在已加载数据中的条目，在覆盖层上播放退出动画。
  // 视图/筛选切换（viewportKey 变化）不播放；视口内仍是未加载骨架时无法判断是否被移除，跳过。
  useLayoutEffect(() => {
    if (listEpoch === 0) return;
    const snapshot = exitSnapshotRef.current;
    exitSnapshotRef.current = null;
    if (!snapshot || snapshot.rows.length === 0 || snapshot.viewportKey !== viewportKey) return;
    const element = scrollRef.current;
    const content = element?.querySelector(':scope > .virtual-list-content');
    if (!element || !content) return;
    const visible = captureVisibleRowKeys(
      rows,
      virtualizer.measurementsCache,
      element.scrollTop,
      element.clientHeight,
      ROW_EXIT_MAX,
    );
    for (const key of visible.keys()) {
      if (key.startsWith('item-') && !lookupItem(Number(key.slice(5)))) return;
    }
    const presentIds = new Set<string>();
    for (const page of pageItems.values()) {
      for (const item of page.items) presentIds.add(item.id);
    }
    mountExitOverlays(content, snapshot.rows, presentIds, motionDuration('exit') + 50);
    // 只在 epoch 变化时比对；rows、pageItems 在同一次渲染中已更新。
  }, [listEpoch]);

  useLayoutEffect(() => {
    lastLayout.current = { viewportKey, rows, measurements: virtualizer.measurementsCache };
  }, [viewportKey, rows, headerHeight, virtualizer]);

  const rowEnterProps = (key: string): { 'data-enter'?: string; enterStyle?: CSSProperties } => {
    const position = rowEnter?.order.get(key);
    if (rowEnter === null || position === undefined) return {};
    return {
      // 交替两个同构 keyframes：连续两个 epoch 都命中同一行时也会重新播放。
      'data-enter': rowEnter.epoch % 2 === 0 ? 'a' : 'b',
      enterStyle: { '--row-enter-delay': `${position * ROW_ENTER_STAGGER_MS}ms` } as CSSProperties,
    };
  };

  const virtualItems = virtualizer.getVirtualItems();

  const firstRendered = virtualItems[0]?.index ?? 0;
  const lastRendered = virtualItems.at(-1)?.index ?? Math.min(rows.length - 1, 30);
  const contentOffset = (virtualizer.scrollOffset ?? 0) + headerHeight;
  const firstVisible = virtualizer.getVirtualItemForOffset(contentOffset)?.index ?? firstRendered;

  useEffect(() => {
    if (rows.length === 0) return;
    const pages = computeNeededPages(rows, firstRendered, lastRendered, total, Math.min(firstVisible, lastRendered));
    // A viewport containing only collapsed headers still needs fresh group selection counts.
    for (const page of pages.length > 0 ? pages : [0]) {
      onRequestPage(page, pageItems.get(page)?.selectionRevision === selectionRevision);
    }
  }, [rows, firstRendered, lastRendered, firstVisible, total, onRequestPage, pageItems, selectionRevision]);

  // Close context menu on outside click / Escape
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  const lookupItem = (globalIndex: number): CleanableItemDTO | undefined => {
    const page = Math.floor(globalIndex / ITEMS_PAGE_SIZE);
    const offsetInPage = globalIndex % ITEMS_PAGE_SIZE;
    return pageItems.get(page)?.items[offsetInPage];
  };

  const openContextMenu = useCallback((item: CleanableItemDTO, x: number, y: number) => {
    const menuWidth = 220;
    const menuHeight = 200;
    const safeX = Math.min(x, Math.max(12, window.innerWidth - menuWidth - 12));
    const safeY = Math.min(y, Math.max(12, window.innerHeight - menuHeight - 12));
    setContextMenu({ item, x: safeX, y: safeY });
  }, []);

  const stickyHeader = <div ref={headerRef} className="page-scroll-header">{header}</div>;
  if (total === 0 || rows.length === 0) {
    return (
      <div ref={scrollRef} className="page-scroll virtual-list-viewport">
        {stickyHeader}
        <div className="hero-center-stage" data-testid="empty-items-state">
          {hasActiveFilters ? (
            <>
              <h3 style={{ margin: 0, fontSize: 16 }}>{t('items.empty.noMatchesTitle')}</h3>
              <p style={{ margin: 0, color: 'var(--text-secondary)' }}>{t('items.empty.noMatchesHint')}</p>
              <button type="button" className="btn-glow-primary" onClick={onResetFilters}>
                {t('items.resetFilters')}
              </button>
            </>
          ) : (
            <>
              <h3 style={{ margin: 0, fontSize: 16 }}>{t('items.empty.noItemsTitle')}</h3>
              {excludedCount > 0 && (
                <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                  {t('items.empty.excludedSkipped', { count: excludedCount })}
                </p>
              )}
              <div style={{ display: 'flex', gap: 10 }}>
                <button type="button" className="btn-subtle-pill" onClick={onRescan}>
                  {t('toolbar.rescan')}
                </button>
                {excludedCount > 0 && (
                  <button type="button" className="btn-subtle-pill" onClick={onOpenExcluded}>
                    {t('items.empty.viewExcluded', { count: excludedCount })}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }


  return (
    <div
      ref={scrollRef}
      className="page-scroll virtual-list-viewport"
      data-testid="virtual-item-list"
      data-list-epoch={listEpoch}
    >
      {stickyHeader}
      <div className="virtual-list-content" style={{ height: virtualizer.getTotalSize() }}>
        {virtualItems.map((vRow) => {
          const desc = rows[vRow.index];
          if (!desc) return null;
          const rowTop = vRow.start - headerHeight;
          const { 'data-enter': enterAttr, enterStyle } = rowEnterProps(desc.key);

          if (desc.kind === 'sectionHeader') {
            const rec: CleanupRecommendation = desc.recommendation;
            const tint = RECOMMENDATION_FILL[rec];
            const textTint = RECOMMENDATION_TEXT[rec];
            const canBulk = rec === 'recommended' || rec === 'reviewSuggested';

            return (
              <div
                key={desc.key}
                className="virtual-row"
                data-row-key={desc.key}
                data-enter={enterAttr}
                style={{ top: rowTop, ...enterStyle }}
              >
                <div className="section-header-row" data-testid={`section-header-${rec}`}>
                  <div className="section-header-left">
                    {canBulk ? (
                      <button
                        type="button"
                        className={`check-btn ${desc.allBulkSelected ? 'checked' : ''}`}
                        style={{ '--check-color': tint } as React.CSSProperties}
                        disabled={isBusy}
                        aria-label={
                          desc.allBulkSelected
                            ? t('items.section.toggleDeselectAria', { name: recommendationDisplayName(rec, locale) })
                            : t('items.section.toggleSelectAria', { name: recommendationDisplayName(rec, locale) })
                        }
                        onClick={() => onToggleSection(rec)}
                        data-testid={`section-toggle-${rec}`}
                      >
                        {desc.allBulkSelected && <Check size={12} strokeWidth={3} />}
                      </button>
                    ) : (
                      <ShieldAlert size={15} style={{ color: textTint }} />
                    )}
                    <span style={{ fontWeight: 700, fontSize: 12.5, color: textTint }}>
                      {recommendationDisplayName(rec, locale)}
                    </span>
                    <span className="mono-num" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                      {t('common.itemsCount', { count: desc.itemCount })}
                    </span>
                  </div>
                  <span className="mono-num" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {formatBytes(desc.totalBytes)}
                  </span>
                </div>
              </div>
            );
          }

          if (desc.kind === 'projectHeader') {
            const canBulk = desc.bulkSelectableCount > 0;
            const canClear = desc.allBulkSelected || (!canBulk && desc.selectedCount > 0);
            const allSelected = desc.selectedCount === desc.itemCount;
            const partiallySelected = desc.selectedCount > 0 && !allSelected;
            const skippedCount = desc.itemCount - desc.bulkSelectableCount;
            const selectTooltip = canClear
              ? t('items.project.deselectTooltip', { name: desc.name })
              : t('items.project.selectTooltip', { bulk: desc.bulkSelectableCount });
            const collapseLabel = t(
              desc.isCollapsed ? 'items.project.expand' : 'items.project.collapse', { name: desc.name }
            );
            return (
              <div
                key={desc.key}
                className="virtual-row"
                data-row-key={desc.key}
                data-enter={enterAttr}
                style={{ top: rowTop, ...enterStyle }}
              >
                <div
                  className="section-header-row project-header-row"
                  data-testid="project-group-header"
                  data-project-id={desc.projectId}
                  data-collapsed={desc.isCollapsed ? 'true' : 'false'}
                >
                  <div className="section-header-left" style={{ flex: 1 }}>
                    <button
                      type="button"
                      className="project-group-collapse-btn"
                      title={collapseLabel}
                      aria-label={collapseLabel}
                      aria-expanded={!desc.isCollapsed}
                      onClick={() => toggleProjectCollapse(desc.projectId)}
                      data-testid="project-group-collapse-toggle"
                    >
                      {desc.isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </button>
                    {!desc.isProtected || canBulk || canClear ? (
                      <button
                        type="button"
                        className={`check-btn ${desc.selectedCount > 0 ? 'checked' : ''}`}
                        style={{ '--check-color': 'var(--fill-link)' } as React.CSSProperties}
                        disabled={isBusy || (!canBulk && !canClear)}
                        title={selectTooltip}
                        aria-label={selectTooltip}
                        aria-checked={partiallySelected ? 'mixed' : allSelected}
                        role="checkbox"
                        onClick={() => onToggleProjectGroup?.(desc.projectId)}
                        data-testid="project-group-toggle"
                      >
                        {allSelected && <Check size={12} strokeWidth={3} />}
                        {partiallySelected && <Minus size={12} strokeWidth={3} />}
                      </button>
                    ) : (
                      <span
                        className="check-btn locked"
                        title={t('items.project.protectedTooltip')}
                        aria-label={t('items.project.protectedAria')}
                        data-testid="project-group-locked"
                      >
                        <Lock size={11} />
                      </span>
                    )}
                    {desc.workspacePath && onRevealWorkspace ? (
                      <button
                        type="button"
                        className="project-header-reveal-btn"
                        title={revealActionTitle(platform, locale)}
                        aria-label={t('items.project.revealWorkspaceAria', { name: desc.name })}
                        onClick={() => onRevealWorkspace(desc.workspacePath as string)}
                        data-testid="project-header-reveal-btn"
                      >
                        <Folder
                          size={14}
                          style={{
                            color: desc.isProtected ? 'var(--text-risk)' : 'var(--text-secondary)',
                          }}
                        />
                      </button>
                    ) : (
                      <Folder
                        size={14}
                        style={{
                          color: desc.isProtected ? 'var(--text-risk)' : 'var(--text-secondary)',
                          flexShrink: 0,
                        }}
                      />
                    )}
                    <span className="project-header-title" title={desc.workspacePath ?? desc.name}>
                      {desc.name}
                    </span>
                    {desc.isProtected && (
                      <span
                        className="badge-pill"
                        style={{
                          background: 'color-mix(in srgb, var(--fill-risk) 16%, transparent)',
                          color: 'var(--text-risk)',
                        }}
                      >
                        {t('items.project.protectedBadge')}
                      </span>
                    )}
                    <span className="mono-num" style={{ fontSize: 11.5, color: 'var(--text-tertiary)', flexShrink: 0 }}>
                      {t('common.itemsCount', { count: desc.itemCount })}
                    </span>
                  </div>

                  {/* 信息与操作分离（AICL-48）：跳过是状态徽标、排除是紧凑图标操作，
                      体积固定为最后一列并右对齐；不可整组排除时用等宽占位，保证体积列成列。 */}
                  <div className="project-header-right">
                    {skippedCount > 0 && (
                      <span
                        className="project-group-skipped"
                        title={t('items.project.bulkSkippedHint', { count: skippedCount })}
                      >
                        {t('items.project.bulkSkipped', { count: skippedCount })}
                      </span>
                    )}
                    {desc.workspacePath && onExcludeProjectGroup ? (
                      <button
                        type="button"
                        className="project-group-exclude-btn"
                        disabled={isBusy}
                        title={t('items.project.excludeAllTooltip')}
                        aria-label={t('items.project.excludeAll')}
                        onClick={() => onExcludeProjectGroup(desc.projectId, desc.name)}
                        data-testid="project-group-exclude-btn"
                      >
                        <EyeOff size={13} />
                      </button>
                    ) : (
                      <span className="project-group-action-slot" aria-hidden="true" />
                    )}
                    <span className="project-header-size mono-num">{formatBytes(desc.totalBytes)}</span>
                  </div>
                </div>
              </div>
            );
          }

          const page = pageItems.get(Math.floor(desc.globalItemIndex / ITEMS_PAGE_SIZE));
          const item = page?.items[desc.globalItemIndex % ITEMS_PAGE_SIZE];
          const cornerClasses = `${desc.isFirstInSection ? 'first' : ''} ${desc.isLastInSection ? 'last' : ''}`;
          const itemRowClass = `item-row-card ${cornerClasses}${desc.projectId ? ' project-child-row' : ''}`;

          if (!page || !item) {
            return (
              <div
                key={desc.key}
                className="virtual-row"
                data-row-key={desc.key}
                data-enter={enterAttr}
                style={{ top: rowTop, ...enterStyle }}
              >
                <div className={itemRowClass}>
                  <div style={{ width: 19, height: 19, borderRadius: 6, background: 'var(--surface-muted)' }} />
                  <div className="item-row-main">
                    <div style={{ width: '40%', height: 12, borderRadius: 4, background: 'var(--surface-muted)' }} />
                    <div style={{ width: '68%', height: 10, borderRadius: 4, background: 'var(--surface-muted)' }} />
                  </div>
                </div>
              </div>
            );
          }

          return (
            <div
              key={desc.key}
              className="virtual-row"
              data-row-key={desc.key}
              data-enter={enterAttr}
              style={{ top: rowTop, ...enterStyle }}
            >
              <ScanItemRow
                item={item}
                itemRowClass={itemRowClass}
                rowIndex={desc.globalItemIndex}
                projectId={desc.projectId}
                platform={platform}
                isBusy={isBusy}
                selectionPending={page.selectionRevision !== selectionRevision}
                onToggleItem={onToggleItem}
                onInspectFullTitle={onInspectFullTitle}
                onRevealItem={onRevealItem}
                openContextMenu={openContextMenu}
              />
            </div>
          );
        })}
      </div>

      {/* 关闭时 contextMenu 立即清空，退出动画期间用保留的菜单内容（需求 9.6）。 */}
      <Presence present={contextMenu !== null}>
        {shownMenu && (
        <div
          className="popover-menu motion-popover"
          style={{ left: shownMenu.x, top: shownMenu.y, '--motion-origin': 'top left' } as CSSProperties}
          onClick={(e) => e.stopPropagation()}
          data-testid="item-context-menu"
        >
          {!isLongOrSessionTitle(shownMenu.item, localizeItem(shownMenu.item, translator).preferredTitle) && (
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => {
                onInspectFullTitle(shownMenu.item);
                setContextMenu(null);
              }}
            >
              <MessageSquareText size={13} />
              <span>{t('items.row.viewFullTitleDetail')}</span>
            </button>
          )}

          <button
            type="button"
            className="popover-menu-item"
            onClick={() => {
              onExcludeItem(shownMenu.item);
              setContextMenu(null);
            }}
            data-testid="ctx-exclude-item"
          >
            <EyeOff size={13} />
            <span>{t('items.row.excludeThis')}</span>
          </button>

          <button
            type="button"
            className="popover-menu-item"
            onClick={() => {
              onCopyPath(shownMenu.item.path);
              setContextMenu(null);
            }}
          >
            <Copy size={13} />
            <span>{t('items.row.copyFullPath')}</span>
          </button>
        </div>
        )}
      </Presence>
    </div>
  );
}

interface ScanItemRowProps {
  item: CleanableItemDTO;
  itemRowClass: string;
  rowIndex: number;
  projectId?: string;
  platform: PlatformKind;
  isBusy: boolean;
  selectionPending: boolean;
  onToggleItem: VirtualizedItemListProps['onToggleItem'];
  onInspectFullTitle: VirtualizedItemListProps['onInspectFullTitle'];
  onRevealItem: VirtualizedItemListProps['onRevealItem'];
  openContextMenu: (item: CleanableItemDTO, x: number, y: number) => void;
}

const ScanItemRow = memo(function ScanItemRow({
  item,
  itemRowClass,
  rowIndex,
  projectId,
  platform,
  isBusy,
  selectionPending,
  onToggleItem,
  onInspectFullTitle,
  onRevealItem,
  openContextMenu,
}: ScanItemRowProps) {
  const { t, locale, translator } = useI18n();
  const localized = localizeItem(item, translator);
  const isLocked = Boolean(localized.hardProtectionReason);
  const recColor = RECOMMENDATION_FILL[item.recommendation];
  const catColor = CATEGORY_COLORS[item.category];
  const abbrPath = abbreviatePath(item.path, platform);
  const safetyText = localized.hardProtectionReason || localized.safetyNote;
  const hasLongOrSessionTitle = isLongOrSessionTitle(item, localized.preferredTitle);

  return (
    <div
      className={`${itemRowClass} ${item.selected ? `is-selected selected-${item.recommendation}` : ''}`}
      data-testid="scan-item-row"
      data-item-id={item.id}
      data-row-index={rowIndex}
      onContextMenu={(e) => {
        e.preventDefault();
        openContextMenu(item, e.clientX, e.clientY);
      }}
    >
      {isLocked ? (
        <span
          className="check-btn locked"
          title={localized.hardProtectionReason}
          aria-label={t('items.row.lockedAria')}
          data-testid="item-locked-badge"
        >
          <Lock size={11} />
        </span>
      ) : (
        <button
          type="button"
          className={`check-btn ${item.selected ? 'checked' : ''}`}
          style={{ '--check-color': recColor } as React.CSSProperties}
          aria-disabled={selectionPending || undefined}
          disabled={isBusy}
          aria-label={
            item.selected
              ? t('items.row.deselectItemAria', { title: localized.preferredTitle })
              : t('items.row.selectItemAria', { title: localized.preferredTitle })
          }
          aria-checked={item.selected}
          role="checkbox"
          onClick={() => {
            if (!selectionPending) onToggleItem(item);
          }}
          data-testid="item-checkbox"
        >
          {item.selected && <Check size={12} strokeWidth={3} />}
        </button>
      )}

      <span style={{ color: 'var(--text-tertiary)', display: 'inline-flex', flexShrink: 0 }}>
        {item.isDirectory ? <Folder size={15} /> : <FileText size={15} />}
      </span>

      <div className="item-row-main">
        <div className="item-row-top">
          <span className="item-row-title" title={localized.preferredTitle}>
            {localized.preferredTitle}
          </span>

          <span
            className="badge-pill"
            style={{
              background: `color-mix(in srgb, ${catColor} 14%, transparent)`,
              color: catColor,
            }}
          >
            {categoryDisplayName(item.category, locale)}
          </span>

          {item.sessionProjectName && (!projectId || projectId === 'unidentified') && (
            <span
              className="badge-pill badge-shrink"
              style={{ background: 'var(--surface-muted)', color: 'var(--text-secondary)' }}
            >
              {item.sessionProjectName}
            </span>
          )}

          {localized.sourceBadge && (
            <span
              className="badge-pill badge-shrink"
              style={{ background: 'var(--surface-muted)', color: 'var(--text-secondary)' }}
            >
              {localized.sourceBadge}
            </span>
          )}

          {item.isRecentlyModified && (
            <span
              className="badge-pill"
              style={{
                background: 'color-mix(in srgb, var(--fill-review) 16%, transparent)',
                color: 'var(--text-review)',
              }}
            >
              {t('items.row.recentActive')}
            </span>
          )}

          {isLocked && (
            <span
              className="badge-pill"
              style={{
                background: 'color-mix(in srgb, var(--fill-risk) 16%, transparent)',
                color: 'var(--text-risk)',
              }}
            >
              {t('items.row.lockedBadge')}
            </span>
          )}

          {item.isGuardedActiveSession && (
            <span
              className="badge-pill"
              title={safetyText}
              style={{
                background: 'color-mix(in srgb, var(--fill-review) 16%, transparent)',
                color: 'var(--text-review)',
              }}
            >
              {t('items.row.guardedActiveBadge')}
            </span>
          )}
        </div>

        <div className="item-row-detail">
          <MiddleEllipsisPath
            path={abbrPath}
            fullPath={item.path}
            suffix={safetyText}
            title={t('items.row.pathTooltip', { note: safetyText, path: item.path })}
          />
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          flexShrink: 0,
        }}
      >
        {/* 行内操作（需求 11.9、11.10）：仅以 opacity 隐藏，按钮始终在 DOM 与 Tab 顺序中。 */}
        <div className="row-actions" data-testid="item-row-actions">
        {hasLongOrSessionTitle && (
          <button
            type="button"
            className="row-action-btn"
            title={t('items.row.viewFullTitleDetail')}
            aria-label={t('items.row.viewFullTitleAria')}
            onClick={() => onInspectFullTitle(item)}
            data-testid="item-full-title-btn"
          >
            <MessageSquareText size={14} />
          </button>
        )}

        <button
          type="button"
          className="row-action-btn"
          title={`${revealActionTitle(platform, locale)}${locale === 'zh-CN' || locale === 'ja' ? '：' : ': '}${abbrPath}`}
          aria-label={revealActionTitle(platform, locale)}
          onClick={() => onRevealItem(item)}
          data-testid="item-reveal-btn"
        >
          <FolderOpen size={14} />
        </button>

        <button
          type="button"
          className="row-action-btn"
          title={t('items.row.moreActions')}
          aria-label={t('items.row.moreActions')}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            openContextMenu(item, rect.left - 180, rect.bottom + 4);
          }}
          data-testid="item-more-btn"
        >
          <MoreHorizontal size={14} />
        </button>
        </div>

        <div style={{ textAlign: 'right', minWidth: 74, marginLeft: 4 }}>
          <div className="mono-num" style={{ fontWeight: 700, fontSize: 12.5 }}>
            {formatBytes(item.sizeBytes)}
          </div>
          <div className="mono-num" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
            {formatShortDateTime(item.modifiedAt, locale)}
          </div>
        </div>
      </div>
    </div>
  );
});
