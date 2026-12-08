import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FilterDTO, ItemSortOrder, ReportSummaryDTO } from '../rpc/types';
import { ItemListView } from './ItemListView';

const SUMMARY: ReportSummaryDTO = {
  scannedAt: '2026-12-07T00:00:00Z',
  totalBuiltInProfilesCount: 5,
  detectedBuiltInClientsCount: 2,
  skippedProtectedCount: 0,
  totalSizeBytes: 30_000_000,
  recommendedSizeBytes: 20_000_000,
  reviewSuggestedSizeBytes: 10_000_000,
  protectedSizeBytes: 5_000_000,
  totalDiskFootprintBytes: 35_000_000,
  totalItemCount: 3,
  totalRecommendedCount: 1,
  totalReviewSuggestedCount: 1,
  totalProtectedItemCount: 1,
};

function renderItemListView(overrides: {
  filter?: FilterDTO;
  searchInput?: string;
  sortOrder?: ItemSortOrder;
  onChangeFilter?: ReturnType<typeof vi.fn>;
  onChangeSearchInput?: ReturnType<typeof vi.fn>;
  onChangeSortOrder?: ReturnType<typeof vi.fn>;
  onResetFilters?: ReturnType<typeof vi.fn>;
} = {}) {
  const onChangeFilter = overrides.onChangeFilter ?? vi.fn();
  const onChangeSearchInput = overrides.onChangeSearchInput ?? vi.fn();
  const onChangeSortOrder = overrides.onChangeSortOrder ?? vi.fn();
  const onResetFilters = overrides.onResetFilters ?? vi.fn();

  render(
    <ItemListView
      visible
      selection={{ kind: 'allClients' }}
      reportSummary={SUMMARY}
      activeClient={null}
      scopeStats={{
        recommendedBytes: 20_000_000,
        recommendedCount: 1,
        reviewBytes: 10_000_000,
        reviewCount: 1,
        protectedBytes: 5_000_000,
        protectedCount: 1,
      }}
      isScanning={false}
      isCleaning={false}
      scanProgress={null}
      excludedCount={0}
      filter={overrides.filter ?? { age: 'all' }}
      searchInput={overrides.searchInput ?? ''}
      sortOrder={overrides.sortOrder ?? 'sizeDesc'}
      groupsSessionsByProject
      groups={[]}
      total={0}
      pageItems={new Map()}
      selectionRevision={0}
      platform="macos"
      effectiveTheme="light"
      viewportKey="all"
      onStartScan={vi.fn()}
      onCancelScan={vi.fn()}
      onOpenExcluded={vi.fn()}
      onOpenClientProjects={vi.fn()}
      onSelectRecommendedInScope={vi.fn()}
      onSelectAllVisible={vi.fn()}
      onInvertVisible={vi.fn()}
      onChangeFilter={onChangeFilter}
      onChangeSearchInput={onChangeSearchInput}
      onChangeSortOrder={onChangeSortOrder}
      onChangeGroupsSessionsByProject={vi.fn()}
      onResetFilters={onResetFilters}
      onRequestPage={vi.fn()}
      onToggleItem={vi.fn()}
      onToggleSection={vi.fn()}
      onToggleProjectGroup={vi.fn()}
      onExcludeItem={vi.fn()}
      onRevealItem={vi.fn()}
      onCopyPath={vi.fn()}
      onInspectFullTitle={vi.fn()}
    />,
  );

  return { onChangeFilter, onChangeSearchInput, onChangeSortOrder, onResetFilters };
}

describe('ItemListView streamlined filtering', () => {
  it('renders 5 primary category tabs and moves custom/protectedData into the options menu', () => {
    renderItemListView();

    expect(screen.getByTestId('cat-filter-all')).toBeInTheDocument();
    expect(screen.getByTestId('cat-filter-sessions')).toBeInTheDocument();
    expect(screen.getByTestId('cat-filter-cache')).toBeInTheDocument();
    expect(screen.getByTestId('cat-filter-temporary')).toBeInTheDocument();
    expect(screen.getByTestId('cat-filter-logs')).toBeInTheDocument();
    expect(screen.queryByTestId('cat-filter-custom')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cat-filter-protectedData')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('control-options-btn'));
    expect(screen.getByTestId('menu-more-cat-filter-custom')).toBeInTheDocument();
    expect(screen.getByTestId('menu-more-cat-filter-protectedData')).toBeInTheDocument();
  });

  it('marks active tier segment with aria-pressed and hides active-filters-bar when no filter is active', () => {
    renderItemListView();
    expect(screen.getByTestId('tier-filter-recommended')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('active-filters-bar')).not.toBeInTheDocument();
  });

  it('renders removable Active Filter Chips for each active criterion and resets individually or all at once', () => {
    const { onChangeFilter, onChangeSearchInput, onChangeSortOrder, onResetFilters } = renderItemListView({
      filter: { recommendation: 'recommended', category: 'custom', age: 'olderThan30Days' },
      searchInput: 'claude',
      sortOrder: 'modifiedDesc',
    });

    expect(screen.getByTestId('tier-filter-recommended')).toHaveAttribute('aria-pressed', 'true');
    const bar = screen.getByTestId('active-filters-bar');
    expect(bar).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('active-filter-chip-risk'));
    expect(onChangeFilter).toHaveBeenCalledWith({ recommendation: null });

    fireEvent.click(screen.getByTestId('active-filter-chip-category'));
    expect(onChangeFilter).toHaveBeenCalledWith({ category: null });

    fireEvent.click(screen.getByTestId('active-filter-chip-age'));
    expect(onChangeFilter).toHaveBeenCalledWith({ age: 'all' });

    fireEvent.click(screen.getByTestId('active-filter-chip-search'));
    expect(onChangeSearchInput).toHaveBeenCalledWith('');

    fireEvent.click(screen.getByTestId('active-filter-chip-sort'));
    expect(onChangeSortOrder).toHaveBeenCalledWith('sizeDesc');

    fireEvent.click(screen.getByTestId('reset-filters-btn'));
    expect(onResetFilters).toHaveBeenCalledTimes(1);
  });
});
