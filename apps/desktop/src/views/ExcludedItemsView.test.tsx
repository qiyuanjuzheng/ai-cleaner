import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DURATION, REDUCED_MOTION_FADE_MS } from '../lib/motion';
import type { ExcludedItemRecordDTO } from '../rpc/types';
import { ExcludedItemsView } from './ExcludedItemsView';

function setReducedMotion(reduced: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: reduced && query.includes('prefers-reduced-motion'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList
  );
}

function makeRecord(id: string): ExcludedItemRecordDTO {
  return {
    id,
    normalizedPath: `/Users/test/.codex/cache/${id}`,
    displayName: `Item ${id}`,
    clientID: 'codex',
    clientName: 'Codex',
    category: 'cache',
    isDirectory: false,
    excludedAt: '2026-11-26T10:00:00Z',
  };
}

describe('ExcludedItemsView restore exit motion (AICL-43)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setReducedMotion(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('flips data-state to closed on restore and invokes onRestore after motionDuration("exit")', () => {
    const onRestore = vi.fn(async () => {});
    const records = [makeRecord('ex-1'), makeRecord('ex-2')];
    render(
      <ExcludedItemsView
        visible
        records={records}
        statuses={{ 'ex-1': true, 'ex-2': true }}
        platform="macos"
        effectiveTheme="light"
        onRestore={onRestore}
        onRestoreAll={vi.fn(async () => {})}
        onReveal={() => {}}
        onCopyPath={() => {}}
      />
    );

    const rows = screen.getAllByTestId('excluded-row');
    expect(rows[0]).toHaveClass('row-exit-item');
    expect(rows[0]).toHaveAttribute('data-state', 'open');
    expect(rows[1]).toHaveAttribute('data-state', 'open');

    const restoreBtns = screen.getAllByTestId('restore-excluded-btn');
    fireEvent.click(restoreBtns[0]);

    expect(rows[0]).toHaveAttribute('data-state', 'closed');
    expect(rows[1]).toHaveAttribute('data-state', 'open');
    expect(onRestore).not.toHaveBeenCalled();

    // 重复点击同一行不重复调度 onRestore
    fireEvent.click(restoreBtns[0]);

    act(() => vi.advanceTimersByTime(DURATION.exit - 1));
    expect(onRestore).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledWith('ex-1');
  });

  it('uses the reduced-motion exit duration when prefers-reduced-motion is enabled', () => {
    setReducedMotion(true);
    const onRestore = vi.fn(async () => {});
    render(
      <ExcludedItemsView
        visible
        records={[makeRecord('ex-1')]}
        statuses={{ 'ex-1': true }}
        platform="macos"
        effectiveTheme="light"
        onRestore={onRestore}
        onRestoreAll={vi.fn(async () => {})}
        onReveal={() => {}}
        onCopyPath={() => {}}
      />
    );

    fireEvent.click(screen.getByTestId('restore-excluded-btn'));
    expect(screen.getByTestId('excluded-row')).toHaveAttribute('data-state', 'closed');

    act(() => vi.advanceTimersByTime(REDUCED_MOTION_FADE_MS - 1));
    expect(onRestore).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledWith('ex-1');
  });

  it('restores row state to open if onRestore rejects', async () => {
    const onRestore = vi.fn(async () => {
      throw new Error('restore failed');
    });
    render(
      <ExcludedItemsView
        visible
        records={[makeRecord('ex-1')]}
        statuses={{ 'ex-1': true }}
        platform="macos"
        effectiveTheme="light"
        onRestore={onRestore}
        onRestoreAll={vi.fn(async () => {})}
        onReveal={() => {}}
        onCopyPath={() => {}}
      />
    );

    fireEvent.click(screen.getByTestId('restore-excluded-btn'));
    expect(screen.getByTestId('excluded-row')).toHaveAttribute('data-state', 'closed');

    await act(async () => {
      vi.advanceTimersByTime(DURATION.exit);
      await Promise.resolve();
    });

    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('excluded-row')).toHaveAttribute('data-state', 'open');
  });

  it('cancels pending single-row restore timers on restore-all and unmount', () => {
    const onRestore = vi.fn(async () => {});
    const onRestoreAll = vi.fn(async () => {});
    const { unmount } = render(
      <ExcludedItemsView
        visible
        records={[makeRecord('ex-1'), makeRecord('ex-2')]}
        statuses={{ 'ex-1': true, 'ex-2': true }}
        platform="macos"
        effectiveTheme="light"
        onRestore={onRestore}
        onRestoreAll={onRestoreAll}
        onReveal={() => {}}
        onCopyPath={() => {}}
      />
    );

    fireEvent.click(screen.getAllByTestId('restore-excluded-btn')[0]);
    fireEvent.click(screen.getByTestId('restore-all-excluded-btn'));
    expect(onRestoreAll).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(DURATION.exit));
    expect(onRestore).not.toHaveBeenCalled();

    // 卸载也会清理尚未触发的定时器
    fireEvent.click(screen.getAllByTestId('restore-excluded-btn')[1]);
    unmount();
    act(() => vi.advanceTimersByTime(DURATION.exit));
    expect(onRestore).not.toHaveBeenCalled();
  });
});
