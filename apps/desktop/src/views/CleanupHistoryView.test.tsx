import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n';
import { DURATION, REDUCED_MOTION_FADE_MS } from '../lib/motion';
import type { CleanupHistoryRecordDTO } from '../rpc/types';
import { CleanupHistoryView } from './CleanupHistoryView';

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

function makeHistoryRecord(id: string, daysAgo: number): CleanupHistoryRecordDTO {
  const date = new Date(Date.now() - daysAgo * 86_400_000);
  return {
    id,
    timestamp: date.toISOString(),
    freedBytes: 4096 * (daysAgo + 1),
    trashedCount: 2,
    clientBreakdown: [{ clientID: 'codex', clientName: 'Codex', freedBytes: 4096 * (daysAgo + 1), itemCount: 2 }],
    categoryBreakdown: [{ category: 'cache', freedBytes: 4096 * (daysAgo + 1), itemCount: 2 }],
    sampleItemNames: [`item-${id}.tmp`],
  };
}

describe('CleanupHistoryView row exit & trend transition motion (AICL-43)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    setReducedMotion(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('flips row data-state to closed on delete and invokes onDeleteRecord after motionDuration("exit")', () => {
    const onDeleteRecord = vi.fn(async () => {});
    const records = [makeHistoryRecord('h-1', 1), makeHistoryRecord('h-2', 2)];

    render(
      <CleanupHistoryView
        visible
        records={records}
        platform="macos"
        effectiveTheme="light"
        onDeleteRecord={onDeleteRecord}
        onClearAll={vi.fn(async () => {})}
      />
    );

    const rows = screen.getAllByTestId('history-recent-row');
    expect(rows[0]).toHaveClass('row-exit-item');
    expect(rows[0]).toHaveAttribute('data-state', 'open');
    expect(rows[1]).toHaveAttribute('data-state', 'open');

    const deleteButtons = screen.getAllByRole('button', { name: '删除清理记录' });
    fireEvent.click(deleteButtons[0]);

    expect(rows[0]).toHaveAttribute('data-state', 'closed');
    expect(rows[1]).toHaveAttribute('data-state', 'open');
    expect(onDeleteRecord).not.toHaveBeenCalled();

    // 重复点击同一行不重复调度 onDeleteRecord
    fireEvent.click(deleteButtons[0]);

    act(() => vi.advanceTimersByTime(DURATION.exit - 1));
    expect(onDeleteRecord).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(onDeleteRecord).toHaveBeenCalledTimes(1);
    expect(onDeleteRecord).toHaveBeenCalledWith('h-1');
  });

  it('uses reduced-motion exit duration and recovers row state if onDeleteRecord rejects', async () => {
    setReducedMotion(true);
    const onDeleteRecord = vi.fn(async () => {
      throw new Error('delete failed');
    });

    render(
      <CleanupHistoryView
        visible
        records={[makeHistoryRecord('h-1', 1)]}
        platform="macos"
        effectiveTheme="light"
        onDeleteRecord={onDeleteRecord}
        onClearAll={vi.fn(async () => {})}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '删除清理记录' }));
    expect(screen.getByTestId('history-recent-row')).toHaveAttribute('data-state', 'closed');

    act(() => vi.advanceTimersByTime(REDUCED_MOTION_FADE_MS - 1));
    expect(onDeleteRecord).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });

    expect(onDeleteRecord).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('history-recent-row')).toHaveAttribute('data-state', 'open');
  });

  it('cancels pending single-row delete timers when clearing all records', () => {
    const onDeleteRecord = vi.fn(async () => {});
    const onClearAll = vi.fn(async () => {});

    render(
      <CleanupHistoryView
        visible
        records={[makeHistoryRecord('h-1', 1)]}
        platform="macos"
        effectiveTheme="light"
        onDeleteRecord={onDeleteRecord}
        onClearAll={onClearAll}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '删除清理记录' }));
    fireEvent.click(screen.getByTestId('history-clear-btn'));
    fireEvent.click(screen.getByTestId('confirm-clear-history-btn'));

    expect(onClearAll).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(DURATION.exit));
    expect(onDeleteRecord).not.toHaveBeenCalled();
  });

  it('remounts the trend series group with motion-view-enter when range or metricMode changes', () => {
    render(
      <CleanupHistoryView
        visible
        records={[makeHistoryRecord('h-1', 1), makeHistoryRecord('h-2', 5)]}
        platform="macos"
        effectiveTheme="light"
        onDeleteRecord={vi.fn(async () => {})}
        onClearAll={vi.fn(async () => {})}
      />
    );

    const initialSeries = screen.getByTestId('history-trend-series');
    expect(initialSeries).toHaveClass('motion-view-enter');
    expect(initialSeries).toHaveAttribute('data-series-key', 'days30-cumulative');

    // 点击已激活的按钮不会重新挂载
    fireEvent.click(screen.getByTestId('history-range-days30'));
    expect(screen.getByTestId('history-trend-series')).toBe(initialSeries);

    // 切换时间范围触发重新挂载
    fireEvent.click(screen.getByTestId('history-range-days7'));
    const afterRange = screen.getByTestId('history-trend-series');
    expect(afterRange).not.toBe(initialSeries);
    expect(afterRange).toHaveClass('motion-view-enter');
    expect(afterRange).toHaveAttribute('data-series-key', 'days7-cumulative');

    // 切换指标（累计 -> 单日）触发重新挂载
    fireEvent.click(screen.getByTestId('history-metric-daily'));
    const afterMetric = screen.getByTestId('history-trend-series');
    expect(afterMetric).not.toBe(afterRange);
    expect(afterMetric).toHaveClass('motion-view-enter');
    expect(afterMetric).toHaveAttribute('data-series-key', 'days7-daily');
  });

  it('renders localized Dev Caches badge for devCache history records in zh-CN and en', () => {
    const devCacheRecord: CleanupHistoryRecordDTO = {
      ...makeHistoryRecord('h-devcache', 0),
      kind: 'devCache',
      clientBreakdown: [{ clientID: 'devcache:uv', clientName: 'uv', freedBytes: 1024 * 1024, itemCount: 1 }],
      sampleItemNames: ['uv'],
    };

    const { unmount } = render(
      <LocaleProvider initialPreference="zh-CN">
        <CleanupHistoryView
          visible
          records={[devCacheRecord]}
          platform="macos"
          effectiveTheme="light"
          onDeleteRecord={vi.fn(async () => {})}
          onClearAll={vi.fn(async () => {})}
        />
      </LocaleProvider>
    );

    const zhBadge = screen.getByTestId('history-devcache-badge');
    expect(zhBadge).toHaveTextContent('开发工具缓存');
    unmount();

    render(
      <LocaleProvider initialPreference="en">
        <CleanupHistoryView
          visible
          records={[devCacheRecord]}
          platform="macos"
          effectiveTheme="light"
          onDeleteRecord={vi.fn(async () => {})}
          onClearAll={vi.fn(async () => {})}
        />
      </LocaleProvider>
    );

    const enBadge = screen.getByTestId('history-devcache-badge');
    expect(enBadge).toHaveTextContent('Dev Caches');
  });
});
