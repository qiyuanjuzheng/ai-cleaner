import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { ReportSummaryDTO, ScanProgressNotification, ScanStage } from '../rpc/types';
import { ItemListView } from '../views/ItemListView';
import { OrbitalScannerHero, SCANNER_EXIT_MS } from './OrbitalScannerHero';
import { PRESENCE_FALLBACK_SLACK_MS } from './Presence';

function progress(stage: ScanStage): ScanProgressNotification {
  return { stage, scannedFileCount: 12, cleanableBytes: 2048, clients: [] } as unknown as ScanProgressNotification;
}

describe('OrbitalScannerHero stage capsules (需求 9.10)', () => {
  it('pulses a capsule only when its status changes, alternating a/b', () => {
    const { rerender } = render(
      <OrbitalScannerHero progress={progress('scanningClients')} effectiveTheme="light" onCancel={() => {}} />
    );
    const first = screen.getByTestId('stage-capsule-scanningClients');
    const second = screen.getByTestId('stage-capsule-analyzingCacheFiles');
    const third = screen.getByTestId('stage-capsule-tallyingCleanableSpace');
    expect(first).not.toHaveAttribute('data-pulse');
    expect(second).not.toHaveAttribute('data-pulse');

    rerender(<OrbitalScannerHero progress={progress('analyzingCacheFiles')} effectiveTheme="light" onCancel={() => {}} />);
    expect(first).toHaveClass('done');
    expect(first).toHaveAttribute('data-pulse', 'a');
    expect(second).toHaveClass('active');
    expect(second).toHaveAttribute('data-pulse', 'a');
    expect(third).not.toHaveAttribute('data-pulse');

    rerender(<OrbitalScannerHero progress={progress('tallyingCleanableSpace')} effectiveTheme="light" onCancel={() => {}} />);
    expect(first).toHaveAttribute('data-pulse', 'a');
    expect(second).toHaveAttribute('data-pulse', 'b');
    expect(third).toHaveAttribute('data-pulse', 'a');
  });
});

describe('OrbitalScannerHero exit (需求 9.10)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('plays the exit animation and completes once on its own animationend', () => {
    const onExitComplete = vi.fn();
    render(
      <OrbitalScannerHero progress={null} effectiveTheme="dark" onCancel={() => {}} exiting onExitComplete={onExitComplete} />
    );
    const hero = screen.getByTestId('orbital-scanner-hero');
    expect(hero).toHaveClass('scanner-exit');
    expect(hero).toHaveAttribute('data-state', 'closed');
    expect(screen.getByTestId('cancel-scan-button')).toBeDisabled();

    fireEvent.animationEnd(screen.getByTestId('stage-capsule-scanningClients'));
    expect(onExitComplete).not.toHaveBeenCalled();
    fireEvent.animationEnd(hero);
    expect(onExitComplete).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(SCANNER_EXIT_MS + PRESENCE_FALLBACK_SLACK_MS));
    expect(onExitComplete).toHaveBeenCalledTimes(1);
  });

  it('falls back to a timeout when animationend never fires', () => {
    const onExitComplete = vi.fn();
    render(
      <OrbitalScannerHero progress={null} effectiveTheme="dark" onCancel={() => {}} exiting onExitComplete={onExitComplete} />
    );
    act(() => vi.advanceTimersByTime(SCANNER_EXIT_MS + PRESENCE_FALLBACK_SLACK_MS - 1));
    expect(onExitComplete).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onExitComplete).toHaveBeenCalledTimes(1);
  });
});

describe('ItemListView scan completion (需求 9.10)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const noop = () => {};
  const summary = {
    detectedBuiltInClientsCount: 1,
    totalBuiltInProfilesCount: 3,
    totalItemCount: 0,
    skippedProtectedCount: 0,
  } as unknown as ReportSummaryDTO;

  function props(overrides: Partial<ComponentProps<typeof ItemListView>>): ComponentProps<typeof ItemListView> {
    return {
      visible: true,
      selection: { kind: 'overview' },
      reportSummary: null,
      activeClient: null,
      scopeStats: {
        recommendedBytes: 0,
        recommendedCount: 0,
        reviewBytes: 0,
        reviewCount: 0,
        protectedBytes: 0,
        protectedCount: 0,
      },
      isScanning: true,
      isCleaning: false,
      scanProgress: progress('tallyingCleanableSpace'),
      historicalFreedBytes: 0,
      excludedCount: 0,
      filter: { age: 'all' },
      searchInput: '',
      sortOrder: 'sizeDesc',
      groups: [],
      total: 0,
      pageItems: new Map(),
      inFlightPages: new Set(),
      platform: 'macos',
      effectiveTheme: 'light',
      viewportKey: 'k',
      onStartScan: noop,
      onCancelScan: noop,
      onReturnToIdle: noop,
      onOpenHistory: noop,
      onOpenExcluded: noop,
      onOpenClientProjects: noop,
      onSelectRecommendedInScope: noop,
      onSelectAllVisible: noop,
      onInvertVisible: noop,
      onClearVisible: noop,
      onClearAllSelection: noop,
      onChangeFilter: noop,
      onChangeSearchInput: noop,
      onChangeSortOrder: noop,
      onResetFilters: noop,
      onRequestPage: noop,
      onToggleItem: noop,
      onToggleSection: noop,
      onExcludeItem: noop,
      onRevealItem: noop,
      onCopyPath: noop,
      onInspectFullTitle: noop,
      ...overrides,
    } as ComponentProps<typeof ItemListView>;
  }

  it('keeps the scanner mounted to exit before the results view enters', () => {
    const { rerender } = render(<ItemListView {...props({})} />);
    const hero = screen.getByTestId('orbital-scanner-hero');
    expect(hero).not.toHaveClass('scanner-exit');

    // 扫描完成：结果已到，扫描进度被清空。
    rerender(<ItemListView {...props({ isScanning: false, reportSummary: summary, scanProgress: null })} />);
    expect(screen.getByTestId('orbital-scanner-hero')).toBe(hero);
    expect(hero).toHaveClass('scanner-exit');
    expect(hero).toHaveTextContent('已扫描 12 个文件');
    expect(screen.queryByTestId('item-list-view')).toBeNull();

    fireEvent.animationEnd(hero);
    expect(screen.queryByTestId('orbital-scanner-hero')).toBeNull();
    expect(screen.getByTestId('item-list-view')).toHaveClass('motion-view-enter');
  });

  it('shows the ready hero immediately when a scan is cancelled', () => {
    const { rerender } = render(<ItemListView {...props({})} />);
    rerender(<ItemListView {...props({ isScanning: false, scanProgress: null })} />);
    expect(screen.queryByTestId('orbital-scanner-hero')).toBeNull();
  });

  it('renders results without the scan-exit entry when no scan just finished', () => {
    render(<ItemListView {...props({ isScanning: false, reportSummary: summary })} />);
    expect(screen.getByTestId('item-list-view')).not.toHaveClass('motion-view-enter');
  });
});
