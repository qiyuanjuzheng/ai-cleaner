import { DURATION } from '../lib/motion';
import { resolve } from 'node:path';
import { readCssWithImports } from '../test/readCss';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { ReportSummaryDTO, ScanProgressNotification, ScanStage } from '../rpc/types';
import { ItemListView } from '../views/ItemListView';
import { OrbitalScannerHero, SCANNER_EXIT_MS } from './OrbitalScannerHero';
import { PRESENCE_FALLBACK_SLACK_MS } from './Presence';
import { TICKER_MIN_GAP_MS } from './ClientTicker';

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
      selectionRevision: 0,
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
describe('OrbitalScannerHero client ticker', () => {
  const client = (id: string, bytes = 10) => ({
    id,
    name: id.toUpperCase(),
    state: 'measured',
    cleanableBytes: bytes,
    itemCount: 1,
  });
  const make = (clients: ReturnType<typeof client>[], files = 1) =>
    ({ stage: 'scanningClients', scannedFileCount: files, cleanableBytes: 0, clients }) as unknown as ScanProgressNotification;
  const view = (p: ScanProgressNotification) => <OrbitalScannerHero progress={p} effectiveTheme="dark" onCancel={() => {}} />;
  const reduced = (on: boolean) =>
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: on && q.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
  beforeEach(() => {
    vi.useFakeTimers();
    // 隔离 LogoScanBroom 的持续 rAF 物理循环，让本组测试专注验证 ClientTicker 自身的定时器调度与清理。
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    reduced(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const SLIDE = TICKER_MIN_GAP_MS;
  const cards = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('.ticker-card')];
  const names = (c: HTMLElement) => cards(c).map((e) => e.textContent?.[0]);
  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  const ids = (n: number) => 'abcdefghijkl'.slice(0, n).split('').map((i) => client(i));
  const pending = (id: string) => ({ ...client(id), state: 'scanning', cleanableBytes: 0, itemCount: 0 });

  it('renders nothing before any client is measured', () => {
    const { container, rerender } = render(view(make([pending('a'), pending('b')])));
    advance(5000);
    expect(cards(container)).toHaveLength(0);
    expect(screen.queryByTestId('client-ticker')).toBeNull();
    rerender(view(make([pending('a'), pending('b')], 9)));
    advance(5000);
    expect(cards(container)).toHaveLength(0);
  });

  it('shows a client the moment its tick arrives, not before', () => {
    const { container, rerender } = render(view(make([pending('a'), pending('b')])));
    rerender(view(make([client('a'), pending('b')])));
    expect(names(container)).toEqual(['A']);
    expect(cards(container)[0].style.left).toBe('0px');
    advance(30000);
    expect(names(container)).toEqual(['A']);
    rerender(view(make([client('a'), client('b')])));
    expect(names(container)).toEqual(['A', 'B']);
    expect(cards(container)[1].style.left).toBe('138px');
    expect(cards(container)[1]).not.toHaveAttribute('data-leaving');
  });

  it('keeps the viewport edge mask in CSS', () => {
    const css = readCssWithImports(resolve(__dirname, '../styles/app.css'));
    const rule = css.slice(css.indexOf('.ticker-row {'), css.indexOf('.ticker-track {'));
    expect(rule).toMatch(/overflow: hidden/);
    expect(rule).toMatch(/-webkit-mask-image: linear-gradient\(to right, transparent/);
    expect(rule).toMatch(/\bmask-image: linear-gradient\(to right, transparent/);
  });

  it('never repeats a client and does not cycle once all are shown', () => {
    const { container } = render(view(make(ids(8))));
    advance(SLIDE * 20);
    expect(names(container)).toEqual(['D', 'E', 'F', 'G', 'H']);
    advance(60000);
    expect(names(container)).toEqual(['D', 'E', 'F', 'G', 'H']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pushes several clients from one tick TICKER_MIN_GAP_MS apart', () => {
    const { container } = render(view(make(ids(3))));
    expect(names(container)).toEqual(['A']);
    advance(SLIDE - 1);
    expect(names(container)).toEqual(['A']);
    advance(1);
    expect(names(container)).toEqual(['A', 'B']);
    advance(SLIDE);
    expect(names(container)).toEqual(['A', 'B', 'C']);
  });

  it('pushes a later single arrival immediately when the last push is at least TICKER_MIN_GAP_MS old', () => {
    const { container, rerender } = render(view(make(ids(1))));
    advance(SLIDE + 1);
    rerender(view(make(ids(2))));
    expect(names(container)).toEqual(['A', 'B']);
    rerender(view(make(ids(3))));
    expect(names(container)).toEqual(['A', 'B']);
    advance(SLIDE);
    expect(names(container)).toEqual(['A', 'B', 'C']);
  });

  it('orders same-tick arrivals by measuredSeq, not array order', () => {
    const seq = (id: string, measuredSeq: number) => ({ ...client(id), measuredSeq });
    const { container } = render(view(make([seq('a', 2), seq('b', 0), seq('c', 1)])));
    advance(SLIDE * 3);
    expect(names(container)).toEqual(['B', 'C', 'A']);
  });
  it('hides 0-byte clients until they have bytes', () => {
    const { container, rerender } = render(view(make([client('a', 0), client('b')])));
    advance(SLIDE * 3);
    expect(names(container)).toEqual(['B']);
    rerender(view(make([client('a', 5), client('b')])));
    advance(SLIDE * 3);
    expect(names(container)).toEqual(['B', 'A']);
  });
  it('updates sizes in place on size-only ticks without re-animating', () => {
    const { rerender, container } = render(view(make([client('a'), client('b')])));
    advance(SLIDE);
    const first = container.querySelector('.ticker-card');
    rerender(view(make([client('a', 2048), client('b')], 50)));
    expect(container.querySelector('.ticker-card')).toBe(first);
    expect(first?.textContent).toContain('2.05 KB');
    advance(SLIDE * 5);
    expect(cards(container)).toHaveLength(2);
    expect(container.querySelector('.ticker-card')).toBe(first);
  });

  it('fades the overflowing left card out and unmounts it after the fallback', () => {
    const { container } = render(view(make(ids(6))));
    advance(SLIDE * 5);
    expect(cards(container)).toHaveLength(6);
    expect(cards(container)[0]).toHaveAttribute('data-leaving');
    advance(DURATION.fade + PRESENCE_FALLBACK_SLACK_MS);
    expect(cards(container)).toHaveLength(5);
    expect(cards(container)[0].textContent).toContain('B');
  });

  it('admits arrivals without waiting or timers while the window is hidden', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get');
    hidden.mockReturnValue(true);
    const { container } = render(view(make(ids(4))));
    expect(names(container)).toEqual(['A', 'B', 'C', 'D']);
    expect(vi.getTimerCount()).toBe(1); // only the leaving-card sweep, none for pacing
    hidden.mockRestore();
  });

  it('flushes a waiting queue when the window becomes hidden', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get');
    hidden.mockReturnValue(false);
    const { container } = render(view(make(ids(4))));
    expect(names(container)).toEqual(['A']);
    hidden.mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(names(container)).toEqual(['A', 'B', 'C', 'D']);
    hidden.mockRestore();
  });

  it('admits on arrival under reduced motion', () => {
    reduced(true);
    const { container } = render(view(make(ids(4))));
    expect(names(container)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('stops all timers on unmount', () => {
    const { unmount } = render(view(make(ids(8))));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
