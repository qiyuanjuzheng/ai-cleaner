import {
  FolderKanban,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  ageFilterDisplayName,
  categoryShortTitle,
  formatBytes,
  recommendationDisplayName,
  sortOrderDisplayName,
} from '../lib/format';
import { RECOMMENDATION_FILL, RECOMMENDATION_TEXT } from '../lib/theme';
import type { ThemeKey } from '../lib/themes';
import type {
  CleanableItemDTO,
  CleanupRecommendation,
  ClientSummaryDTO,
  FilterDTO,
  ItemAgeFilter,
  ItemGroupDTO,
  ItemSortOrder,
  PlatformKind,
  ProjectItemGroupDTO,
  ReportSummaryDTO,
  ScanCategory,
  ScanProgressNotification,
  SidebarSelection,
} from '../rpc/types';
import { OrbitalScannerHero } from '../components/OrbitalScannerHero';
import { CountUp } from '../components/CountUp';
import { Presence, useRetainedValue } from '../components/Presence';
import { ScanReadyHero } from '../components/ScanReadyHero';
import { StorageRingGauge } from '../components/StorageRingGauge';
import { VirtualizedItemList } from '../components/VirtualizedItemList';

interface ScopeStats {
  recommendedBytes: number;
  recommendedCount: number;
  reviewBytes: number;
  reviewCount: number;
  protectedBytes: number;
  protectedCount: number;
}

interface ItemListViewProps {
  visible: boolean;
  selection: SidebarSelection;
  reportSummary: ReportSummaryDTO | null;
  activeClient: ClientSummaryDTO | null;
  scopeStats: ScopeStats;
  isScanning: boolean;
  isCleaning: boolean;
  scanProgress: ScanProgressNotification | null;
  excludedCount: number;
  filter: FilterDTO;
  searchInput: string;
  sortOrder: ItemSortOrder;
  groupsSessionsByProject: boolean;
  groups: ItemGroupDTO[];
  projectGroups?: ProjectItemGroupDTO[];
  total: number;
  pageItems: Map<number, CleanableItemDTO[]>;
  inFlightPages: ReadonlySet<number>;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  /** 当前 data-theme-key，用于扫描光球与扫描器的 Kiroween 变体（需求 6.9、6.10）。 */
  themeKey?: ThemeKey;
  viewportKey: string;
  onStartScan: () => void;
  onCancelScan: () => void;
  onOpenExcluded: () => void;
  onOpenClientProjects: (clientId: string) => void;
  onRequestUninstall?: (client: ClientSummaryDTO) => void;
  onSelectRecommendedInScope: () => void;
  onSelectAllVisible: () => void;
  onInvertVisible: () => void;
  onChangeFilter: (patch: Partial<FilterDTO>) => void;
  onChangeSearchInput: (value: string) => void;
  onChangeSortOrder: (sort: ItemSortOrder) => void;
  onChangeGroupsSessionsByProject: (grouped: boolean) => void;
  onResetFilters: () => void;
  onRequestPage: (pageIndex: number) => void;
  onToggleItem: (item: CleanableItemDTO) => void;
  onToggleSection: (recommendation: 'recommended' | 'reviewSuggested') => void;
  onToggleProjectGroup: (projectId: string) => void;
  onExcludeItem: (item: CleanableItemDTO) => void;
  onRevealItem: (item: CleanableItemDTO) => void;
  onCopyPath: (path: string) => void;
  onInspectFullTitle: (item: CleanableItemDTO) => void;
}

const ALL_CATEGORIES: ScanCategory[] = ['sessions', 'cache', 'temporary', 'logs', 'custom', 'protectedData'];
const AGE_OPTIONS: ItemAgeFilter[] = ['all', 'olderThan7Days', 'olderThan30Days', 'olderThan90Days'];
const SORT_OPTIONS: ItemSortOrder[] = ['sizeDesc', 'sizeAsc', 'modifiedDesc', 'modifiedAsc', 'nameAsc'];

export function ItemListView({
  visible,
  selection,
  reportSummary,
  activeClient,
  scopeStats,
  isScanning,
  isCleaning,
  scanProgress,
  excludedCount,
  filter,
  searchInput,
  sortOrder,
  groupsSessionsByProject,
  groups,
  projectGroups,
  total,
  pageItems,
  inFlightPages,
  platform,
  effectiveTheme,
  themeKey,
  viewportKey,
  onStartScan,
  onCancelScan,
  onOpenExcluded,
  onOpenClientProjects,
  onRequestUninstall,
  onSelectRecommendedInScope,
  onSelectAllVisible,
  onInvertVisible,
  onChangeFilter,
  onChangeSearchInput,
  onChangeSortOrder,
  onChangeGroupsSessionsByProject,
  onResetFilters,
  onRequestPage,
  onToggleItem,
  onToggleSection,
  onToggleProjectGroup,
  onExcludeItem,
  onRevealItem,
  onCopyPath,
  onInspectFullTitle,
}: ItemListViewProps) {
  const [hoveredTier, setHoveredTier] = useState<CleanupRecommendation | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  // 扫描完成过渡（需求 9.10）：扫描器先缩放至 0.96 并淡出，结束后结果视图按视图过渡进入。
  // scanning → exiting（扫描器退出中）→ entering（结果视图带 .motion-view-enter 挂载）。
  const scannerActive = visible && !reportSummary && isScanning;
  const [scanFlow, setScanFlow] = useState<'idle' | 'scanning' | 'exiting' | 'entering'>(
    scannerActive ? 'scanning' : 'idle'
  );
  if (scannerActive) {
    if (scanFlow !== 'scanning') setScanFlow('scanning');
  } else if (scanFlow === 'scanning') {
    setScanFlow(visible && reportSummary ? 'exiting' : 'idle');
  } else if (scanFlow !== 'idle' && (!visible || !reportSummary)) {
    setScanFlow('idle');
  }
  const shownScanProgress = useRetainedValue(scanProgress);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  if (!visible) return null;

  if (scanFlow === 'exiting') {
    return (
      <OrbitalScannerHero
        progress={shownScanProgress}
        effectiveTheme={effectiveTheme}
        themeKey={themeKey}
        onCancel={onCancelScan}
        exiting
        onExitComplete={() => setScanFlow('entering')}
      />
    );
  }

  if (!reportSummary) {
    return isScanning ? (
      <OrbitalScannerHero
        progress={scanProgress}
        effectiveTheme={effectiveTheme}
        themeKey={themeKey}
        onCancel={onCancelScan}
      />
    ) : (
      <ScanReadyHero
        themeKey={themeKey}
        platform={platform}
        onStartScan={onStartScan}
      />
    );
  }

  const highlightedTier = hoveredTier ?? filter.recommendation ?? null;
  const hasActiveFilters = Boolean(
    searchInput.trim() ||
      filter.category ||
      filter.recommendation ||
      (filter.age && filter.age !== 'all')
  );
  const hasCustomOptions = Boolean(
    (filter.age && filter.age !== 'all') ||
      sortOrder !== 'sizeDesc' ||
      (filter.category === 'sessions' && !groupsSessionsByProject)
  );

  const headerTitle = activeClient ? activeClient.name : '空间总览';
  const totalCleanableCount = scopeStats.recommendedCount + scopeStats.reviewCount;
  const headerSubtitle = activeClient
    ? `共 ${totalCleanableCount} 项可清理${scopeStats.protectedCount > 0 ? ` · ${scopeStats.protectedCount} 项不建议清理` : ''}`
    : `已检测 ${reportSummary.detectedBuiltInClientsCount} / ${reportSummary.totalBuiltInProfilesCount} 款客户端 · 共 ${reportSummary.totalItemCount} 项可清理`;

  const noticeText =
    activeClient?.kind === 'unattributedTemp'
      ? '系统临时目录未归属项已跳过其他用户文件、符号链接与活跃锁文件，所有条目均需手动单选确认。'
      : !activeClient && reportSummary.skippedProtectedCount > 0
        ? `已自动跳过 ${reportSummary.skippedProtectedCount} 项系统与敏感路径。`
        : null;

  const tiers: Array<{ tier: CleanupRecommendation; bytes: number; count: number }> = [
    { tier: 'recommended', bytes: scopeStats.recommendedBytes, count: scopeStats.recommendedCount },
    { tier: 'reviewSuggested', bytes: scopeStats.reviewBytes, count: scopeStats.reviewCount },
    { tier: 'notRecommended', bytes: scopeStats.protectedBytes, count: scopeStats.protectedCount },
  ];

  const openOptionsMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setMenuPos({
      left: Math.max(12, rect.right - 220),
      top: rect.bottom + 6,
    });
    setMenuOpen((prev) => !prev);
  };

  const header = (
    <>
      <div className="dashboard-wrap">
        <div className="glass-hero-card">
          <div className="dashboard-inner">
            <div className="dashboard-top">
              <StorageRingGauge
                recommendedBytes={scopeStats.recommendedBytes}
                reviewBytes={scopeStats.reviewBytes}
                protectedBytes={scopeStats.protectedBytes}
                highlightedTier={highlightedTier}
              />

              <div className="dashboard-right">
                <div className="dashboard-title-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h1 className="dashboard-title" data-testid="dashboard-title">
                      {headerTitle}
                    </h1>
                    <div className="dashboard-subtitle mono-num">{headerSubtitle}</div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    {activeClient?.kind === 'builtInClient' &&
                      activeClient.install?.installed &&
                      onRequestUninstall && (
                        <button
                          type="button"
                          className="btn-subtle-pill"
                          disabled={isCleaning || isScanning}
                          onClick={() => onRequestUninstall(activeClient)}
                          data-testid="uninstall-client-btn"
                          title={`卸载 ${activeClient.name}`}
                        >
                          <Trash2 size={13} style={{ color: RECOMMENDATION_TEXT.notRecommended }} />
                          <span>卸载…</span>
                        </button>
                      )}

                    {scopeStats.recommendedCount > 0 && (
                      <button
                        type="button"
                        className="btn-glow-primary"
                        disabled={isCleaning || isScanning}
                        onClick={onSelectRecommendedInScope}
                        data-testid="select-recommended-btn"
                      >
                        <Sparkles size={13} />
                        <span className="mono-num">
                          勾选建议清理项 · {formatBytes(scopeStats.recommendedBytes)}
                        </span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="tier-strip">
                  {tiers.map(({ tier, bytes, count }) => {
                    const isSelected = filter.recommendation === tier;
                    const tint = RECOMMENDATION_FILL[tier];
                    const textTint = RECOMMENDATION_TEXT[tier];
                    return (
                      <button
                        key={tier}
                        type="button"
                        className={`tier-segment ${isSelected ? 'active' : ''}`}
                        style={{ '--tier-tint': tint } as CSSProperties}
                        onMouseEnter={() => setHoveredTier(tier)}
                        onMouseLeave={() => setHoveredTier((prev) => (prev === tier ? null : prev))}
                        onClick={() =>
                          onChangeFilter({
                            recommendation: isSelected ? null : tier,
                          })
                        }
                        data-testid={`tier-filter-${tier}`}
                      >
                        <span className="tier-dot" style={{ background: tint }} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11.5 }}>
                            <span style={{ color: isSelected ? 'var(--text-primary)' : 'var(--text-secondary)', fontWeight: isSelected ? 600 : 500 }}>
                              {recommendationDisplayName(tier)}
                            </span>
                            <span className="mono-num" style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                              ({count})
                            </span>
                          </div>
                          <CountUp
                            value={bytes}
                            className="mono-num"
                            style={{
                              display: 'block',
                              fontSize: 13.5,
                              fontWeight: 700,
                              color: bytes > 0 ? (isSelected || hoveredTier === tier ? textTint : 'var(--text-primary)') : 'var(--text-tertiary)',
                            }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="control-bar">
        <div className="segmented-track" role="tablist" aria-label="按类别筛选">
          <button
            type="button"
            className={`segmented-btn ${!filter.category ? 'active' : ''}`}
            onClick={() => onChangeFilter({ category: null })}
            data-testid="cat-filter-all"
          >
            全部
          </button>
          {ALL_CATEGORIES.map((category) => (
            <button
              key={category}
              type="button"
              className={`segmented-btn ${filter.category === category ? 'active' : ''}`}
              onClick={() => onChangeFilter({ category })}
              data-testid={`cat-filter-${category}`}
            >
              {categoryShortTitle(category)}
            </button>
          ))}
        </div>

        <span className="control-bar-spacer" />

        {hasActiveFilters && (
          <button
            type="button"
            className="control-bar-link"
            onClick={onResetFilters}
            data-testid="reset-filters-btn"
          >
            重置筛选
          </button>
        )}

        {selection.kind === 'client' && activeClient?.kind === 'builtInClient' && (
          <button
            type="button"
            className="toolbar-btn control-bar-collapsible"
            onClick={() => onOpenClientProjects(selection.clientId)}
            title="查看当前客户端的项目会话"
            aria-label="项目会话"
            data-testid="open-project-sessions-btn"
          >
            <FolderKanban size={13} />
            <span className="control-bar-collapsible-label">项目会话</span>
          </button>
        )}

        <div className="search-box">
          <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => onChangeSearchInput(e.target.value)}
            placeholder="搜索条目、项目或路径…"
            aria-label="搜索条目"
            data-testid="items-search-input"
          />
          {searchInput && (
            <button
              type="button"
              style={{ border: 'none', background: 'transparent', padding: 0, color: 'var(--text-tertiary)' }}
              onClick={() => onChangeSearchInput('')}
              aria-label="清空搜索"
            >
              <X size={13} />
            </button>
          )}
        </div>

        <button
          ref={menuAnchorRef}
          type="button"
          className="toolbar-btn icon-only"
          style={{ position: 'relative' }}
          onClick={openOptionsMenu}
          aria-label="排序、时间筛选与批量操作"
          title="排序、时间筛选与批量操作"
          data-testid="control-options-btn"
        >
          <SlidersHorizontal size={14} />
          {hasCustomOptions && (
            <span
              style={{
                position: 'absolute',
                top: 5,
                right: 5,
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: 'var(--fill-link)',
              }}
            />
          )}
        </button>

        <Presence present={menuOpen}>
          <div
            className="popover-menu motion-popover"
            style={
              {
                left: menuPos.left,
                top: menuPos.top,
                maxHeight: `calc(100vh - ${menuPos.top + 12}px)`,
                overflowY: 'auto',
                '--motion-origin': 'top right',
              } as CSSProperties
            }
            onClick={(e) => e.stopPropagation()}
            data-testid="control-options-menu"
          >
            {/* 窄容器（< 640 px）下分类分段控件收入此分组，显隐由 app.css 的容器查询控制（需求 11.3）。 */}
            <div className="control-menu-category" role="group" aria-label="分类" data-testid="control-menu-category">
              <div className="popover-menu-label">分类</div>
              {([null, ...ALL_CATEGORIES] as Array<ScanCategory | null>).map((category) => (
                <button
                  key={category ?? 'all'}
                  type="button"
                  className="popover-menu-item"
                  onClick={() => {
                    onChangeFilter({ category });
                    setMenuOpen(false);
                  }}
                  data-testid={`menu-cat-filter-${category ?? 'all'}`}
                >
                  <span style={{ width: 12 }}>{(filter.category ?? null) === category ? '✓' : ''}</span>
                  <span>{category ? categoryShortTitle(category) : '全部'}</span>
                </button>
              ))}
              <div className="popover-menu-sep" />
            </div>

            <div className="popover-menu-label">修改时间筛选</div>
            {AGE_OPTIONS.map((age) => (
              <button
                key={age}
                type="button"
                className="popover-menu-item"
                onClick={() => {
                  onChangeFilter({ age });
                  setMenuOpen(false);
                }}
              >
                <span style={{ width: 12 }}>{(filter.age ?? 'all') === age ? '✓' : ''}</span>
                <span>{ageFilterDisplayName(age)}</span>
              </button>
            ))}

            <div className="popover-menu-sep" />
            <div className="popover-menu-label">排序方式</div>
            {SORT_OPTIONS.map((sort) => (
              <button
                key={sort}
                type="button"
                className="popover-menu-item"
                onClick={() => {
                  onChangeSortOrder(sort);
                  setMenuOpen(false);
                }}
              >
                <span style={{ width: 12 }}>{sortOrder === sort ? '✓' : ''}</span>
                <span>{sortOrderDisplayName(sort)}</span>
              </button>
            ))}

            {filter.category === 'sessions' && (
              <>
                <div className="popover-menu-sep" />
                <div className="popover-menu-label">会话分组</div>
                <button
                  type="button"
                  className="popover-menu-item"
                  onClick={() => {
                    onChangeGroupsSessionsByProject(true);
                    setMenuOpen(false);
                  }}
                  data-testid="menu-session-group-project"
                >
                  <span style={{ width: 12 }}>{groupsSessionsByProject ? '✓' : ''}</span>
                  <span>按项目会话分组</span>
                </button>
                <button
                  type="button"
                  className="popover-menu-item"
                  onClick={() => {
                    onChangeGroupsSessionsByProject(false);
                    setMenuOpen(false);
                  }}
                  data-testid="menu-session-group-recommendation"
                >
                  <span style={{ width: 12 }}>{!groupsSessionsByProject ? '✓' : ''}</span>
                  <span>按清理建议</span>
                </button>
              </>
            )}

            <div className="popover-menu-sep" />
            <div className="popover-menu-label">批量选择</div>
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => {
                onSelectAllVisible();
                setMenuOpen(false);
              }}
            >
              全选当前列表
            </button>
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => {
                onInvertVisible();
                setMenuOpen(false);
              }}
            >
              反选
            </button>
          </div>
        </Presence>
      </div>

      {noticeText && (
        <div className="scope-notice-banner">
          <ShieldCheck size={14} style={{ color: 'var(--fill-recommended)', flexShrink: 0 }} />
          <span>{noticeText}</span>
        </div>
      )}
    </>
  );

  return (
    <div
      className={scanFlow === 'entering' ? 'motion-view-enter' : undefined}
      style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0px', minHeight: 0 }}
      data-testid="item-list-view"
    >
      <VirtualizedItemList
        header={header}
        groups={groups}
        projectGroups={projectGroups}
        total={total}
        pageItems={pageItems}
        inFlightPages={inFlightPages}
        onRequestPage={onRequestPage}
        onToggleItem={onToggleItem}
        onToggleSection={onToggleSection}
        onToggleProjectGroup={onToggleProjectGroup}
        onExcludeItem={onExcludeItem}
        onRevealItem={onRevealItem}
        onCopyPath={onCopyPath}
        onInspectFullTitle={onInspectFullTitle}
        isBusy={isCleaning || isScanning}
        platform={platform}
        hasActiveFilters={hasActiveFilters}
        excludedCount={excludedCount}
        onResetFilters={onResetFilters}
        onRescan={onStartScan}
        onOpenExcluded={onOpenExcluded}
        viewportKey={viewportKey}
      />
    </div>
  );
}
