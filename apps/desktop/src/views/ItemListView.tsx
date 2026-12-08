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
import type { CSSProperties, ReactNode } from 'react';
import { localizeClientName, useI18n } from '../i18n';
import {
  ageFilterDisplayName,
  categoryShortTitle,
  formatBytes,
  recommendationDisplayName,
  sortOrderDisplayName,
} from '../lib/format';
import { RECOMMENDATION_FILL, RECOMMENDATION_TEXT } from '../lib/theme';
import type { ThemeKey } from '../lib/themes';
import type { ItemPage } from '../lib/virtualRows';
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
import { LogoScanHero } from '../components/LogoScanHero';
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
  pageItems: ReadonlyMap<number, ItemPage>;
  selectionRevision: number;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  /** 当前 data-theme-key，用于扫描光球与扫描器的 Kiroween 变体（需求 6.9、6.10）。 */
  themeKey?: ThemeKey;
  viewportKey: string;
  overviewModeSwitch?: ReactNode;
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
  onRequestPage: (pageIndex: number, hasCurrentItems: boolean) => void;
  onToggleItem: (item: CleanableItemDTO) => void;
  onToggleSection: (recommendation: 'recommended' | 'reviewSuggested') => void;
  onToggleProjectGroup: (projectId: string) => void;
  onExcludeProjectGroup?: (projectId: string, name: string) => void;
  onExcludeItem: (item: CleanableItemDTO) => void;
  onRevealItem: (item: CleanableItemDTO) => void;
  onRevealWorkspace?: (workspacePath: string) => void;
  onCopyPath: (path: string) => void;
  onInspectFullTitle: (item: CleanableItemDTO) => void;
}

const PRIMARY_CATEGORIES: ScanCategory[] = ['sessions', 'cache', 'temporary', 'logs'];
const SECONDARY_CATEGORIES: ScanCategory[] = ['custom', 'protectedData'];
const ALL_CATEGORIES: ScanCategory[] = [...PRIMARY_CATEGORIES, ...SECONDARY_CATEGORIES];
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
  selectionRevision,
  platform,
  effectiveTheme,
  themeKey,
  viewportKey,
  overviewModeSwitch,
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
  onExcludeProjectGroup,
  onExcludeItem,
  onRevealItem,
  onRevealWorkspace,
  onCopyPath,
  onInspectFullTitle,
}: ItemListViewProps) {
  const { t, locale } = useI18n();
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

  const isKiroween = themeKey === 'kiroween';

  // 非 Kiroween 主题下：等待扫描、扫描中与扫描退出共用同一持久化 LogoScanHero，
  // 保证「等待扫描 ⇄ 扫描中」中间 Logo 舞台不卸载，实现无缝连续物理过渡。
  if (!isKiroween && (scanFlow === 'exiting' || !reportSummary)) {
    return (
      <LogoScanHero
        isScanning={isScanning}
        exiting={scanFlow === 'exiting'}
        onExitComplete={() => setScanFlow('entering')}
        progress={scanFlow === 'exiting' ? shownScanProgress : scanProgress}
        platform={platform}
        effectiveTheme={effectiveTheme}
        onStartScan={onStartScan}
        onCancelScan={onCancelScan}
      />
    );
  }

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
        effectiveTheme={effectiveTheme}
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
      (filter.category && SECONDARY_CATEGORIES.includes(filter.category)) ||
      (filter.category === 'sessions' && !groupsSessionsByProject)
  );

  const activeFilterChips: Array<{ key: string; label: string; onClear: () => void }> = [];
  if (filter.recommendation) {
    activeFilterChips.push({
      key: 'risk',
      label: t('items.activeFilters.risk', { value: recommendationDisplayName(filter.recommendation, locale) }),
      onClear: () => onChangeFilter({ recommendation: null }),
    });
  }
  if (filter.category) {
    activeFilterChips.push({
      key: 'category',
      label: t('items.activeFilters.category', { value: categoryShortTitle(filter.category, locale) }),
      onClear: () => onChangeFilter({ category: null }),
    });
  }
  if (filter.age && filter.age !== 'all') {
    activeFilterChips.push({
      key: 'age',
      label: t('items.activeFilters.age', { value: ageFilterDisplayName(filter.age, locale) }),
      onClear: () => onChangeFilter({ age: 'all' }),
    });
  }
  if (searchInput.trim()) {
    activeFilterChips.push({
      key: 'search',
      label: t('items.activeFilters.search', { value: searchInput.trim() }),
      onClear: () => onChangeSearchInput(''),
    });
  }
  if (sortOrder !== 'sizeDesc') {
    activeFilterChips.push({
      key: 'sort',
      label: t('items.activeFilters.sort', { value: sortOrderDisplayName(sortOrder, locale) }),
      onClear: () => onChangeSortOrder('sizeDesc'),
    });
  }

  const headerTitle = activeClient
    ? localizeClientName(activeClient.id, activeClient.name, t, locale)
    : t('sidebar.nav.allClients');
  const totalCleanableCount = scopeStats.recommendedCount + scopeStats.reviewCount;

  let headerSubtitle: string;
  if (!activeClient) {
    headerSubtitle = t('items.overviewSubtitle', {
      detected: reportSummary.detectedBuiltInClientsCount,
      count: reportSummary.totalItemCount,
    });
  } else if (scopeStats.protectedCount > 0) {
    headerSubtitle = t('items.clientSubtitleWithProtected', {
      count: totalCleanableCount,
      protected: scopeStats.protectedCount,
    });
  } else {
    headerSubtitle = t('items.clientSubtitle', { count: totalCleanableCount });
  }

  let noticeText: string | null = null;
  if (activeClient?.kind === 'unattributedTemp') {
    noticeText = t('items.unattributedHint');
  } else if (!activeClient && reportSummary.skippedProtectedCount > 0) {
    noticeText = t('items.skippedProtectedHint', { count: reportSummary.skippedProtectedCount });
  }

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
                          title={t('items.uninstallTitle', { client: headerTitle })}
                        >
                          <Trash2 size={13} style={{ color: RECOMMENDATION_TEXT.notRecommended }} />
                          <span>{t('items.uninstallShort')}</span>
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
                          {t('items.selectRecommendedCta', { size: formatBytes(scopeStats.recommendedBytes) })}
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
                    const tierLabel = recommendationDisplayName(tier, locale);
                    return (
                      <button
                        key={tier}
                        type="button"
                        className={`tier-segment ${isSelected ? 'active' : ''}`}
                        style={{ '--tier-tint': tint } as CSSProperties}
                        aria-pressed={isSelected}
                        title={t(isSelected ? 'items.tier.clearFilterTitle' : 'items.tier.filterTitle', {
                          tier: tierLabel,
                        })}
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
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11.5, minWidth: 0 }}>
                            <span
                              style={{
                                color: isSelected ? 'var(--text-primary)' : 'var(--text-secondary)',
                                fontWeight: isSelected ? 600 : 500,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {tierLabel}
                            </span>
                            <span className="mono-num" style={{ fontSize: 10.5, color: 'var(--text-tertiary)', flexShrink: 0 }}>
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
                        {isSelected && <X size={11} className="tier-clear-icon" aria-hidden="true" />}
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
        <div className="segmented-track" role="tablist" aria-label={t('items.filterByCategoryAria')}>
          <button
            type="button"
            className={`segmented-btn ${!filter.category ? 'active' : ''}`}
            onClick={() => onChangeFilter({ category: null })}
            data-testid="cat-filter-all"
          >
            {t('common.all')}
          </button>
          {PRIMARY_CATEGORIES.map((category) => (
            <button
              key={category}
              type="button"
              className={`segmented-btn ${filter.category === category ? 'active' : ''}`}
              onClick={() => onChangeFilter({ category })}
              data-testid={`cat-filter-${category}`}
            >
              {categoryShortTitle(category, locale)}
            </button>
          ))}
        </div>

        <span className="control-bar-spacer" />

        {selection.kind === 'client' && activeClient?.kind === 'builtInClient' && (
          <button
            type="button"
            className="toolbar-btn control-bar-collapsible"
            onClick={() => onOpenClientProjects(selection.clientId)}
            title={t('items.projectSessionsTitle')}
            aria-label={t('items.projectSessionsLabel')}
            data-testid="open-project-sessions-btn"
          >
            <FolderKanban size={13} />
            <span className="control-bar-collapsible-label">{t('items.projectSessionsLabel')}</span>
          </button>
        )}

        <div className="search-box">
          <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => onChangeSearchInput(e.target.value)}
            placeholder={t('items.searchPlaceholder')}
            aria-label={t('items.searchAria')}
            data-testid="items-search-input"
          />
          {searchInput && (
            <button
              type="button"
              style={{ border: 'none', background: 'transparent', padding: 0, color: 'var(--text-tertiary)' }}
              onClick={() => onChangeSearchInput('')}
              aria-label={t('items.clearSearchAria')}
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
          aria-label={t('items.controlsMenuAria')}
          title={t('items.controlsMenuAria')}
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
            <div className="control-menu-category" role="group" aria-label={t('items.filter.category')} data-testid="control-menu-category">
              <div className="popover-menu-label">{t('items.filter.category')}</div>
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
                  <span>{category ? categoryShortTitle(category, locale) : t('common.all')}</span>
                </button>
              ))}
              <div className="popover-menu-sep" />
            </div>

            <div className="control-menu-more-categories" role="group" aria-label={t('items.filter.moreCategories')}>
              <div className="popover-menu-label">{t('items.filter.moreCategories')}</div>
              {SECONDARY_CATEGORIES.map((category) => (
                <button
                  key={category}
                  type="button"
                  className="popover-menu-item"
                  onClick={() => {
                    onChangeFilter({ category: filter.category === category ? null : category });
                    setMenuOpen(false);
                  }}
                  data-testid={`menu-more-cat-filter-${category}`}
                >
                  <span style={{ width: 12 }}>{filter.category === category ? '✓' : ''}</span>
                  <span>{categoryShortTitle(category, locale)}</span>
                </button>
              ))}
              <div className="popover-menu-sep" />
            </div>

            <div className="popover-menu-label">{t('items.filter.ageHeading')}</div>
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
                <span>{ageFilterDisplayName(age, locale)}</span>
              </button>
            ))}

            <div className="popover-menu-sep" />
            <div className="popover-menu-label">{t('items.filter.sortHeading')}</div>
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
                <span>{sortOrderDisplayName(sort, locale)}</span>
              </button>
            ))}

            {filter.category === 'sessions' && (
              <>
                <div className="popover-menu-sep" />
                <div className="popover-menu-label">{t('items.filter.groupHeading')}</div>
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
                  <span>{t('items.groupBy.projectSessions')}</span>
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
                  <span>{t('items.groupBy.recommendation')}</span>
                </button>
              </>
            )}

            <div className="popover-menu-sep" />
            <div className="popover-menu-label">{t('items.bulkHeading')}</div>
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => {
                onSelectAllVisible();
                setMenuOpen(false);
              }}
            >
              {t('items.bulk.selectAllVisible')}
            </button>
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => {
                onInvertVisible();
                setMenuOpen(false);
              }}
            >
              {t('items.bulk.invert')}
            </button>
          </div>
        </Presence>
      </div>

      {activeFilterChips.length > 0 && (
        <div
          className="active-filters-bar"
          role="region"
          aria-label={t('items.activeFilters.aria')}
          data-testid="active-filters-bar"
        >
          {activeFilterChips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className="active-filter-chip"
              onClick={chip.onClear}
              data-testid={`active-filter-chip-${chip.key}`}
            >
              <span>{chip.label}</span>
              <X size={11} aria-hidden="true" />
            </button>
          ))}
          <button
            type="button"
            className="control-bar-link"
            onClick={onResetFilters}
            data-testid="reset-filters-btn"
          >
            {t('items.resetFilters')}
          </button>
        </div>
      )}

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
      {selection.kind === 'allClients' && overviewModeSwitch}
      <VirtualizedItemList
        header={header}
        groups={groups}
        projectGroups={projectGroups}
        total={total}
        pageItems={pageItems}
        selectionRevision={selectionRevision}
        onRequestPage={onRequestPage}
        onToggleItem={onToggleItem}
        onToggleSection={onToggleSection}
        onToggleProjectGroup={onToggleProjectGroup}
        onExcludeProjectGroup={onExcludeProjectGroup}
        onExcludeItem={onExcludeItem}
        onRevealItem={onRevealItem}
        onRevealWorkspace={onRevealWorkspace}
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
