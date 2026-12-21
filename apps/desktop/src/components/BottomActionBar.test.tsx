import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RECOMMENDATION_FILL } from '../lib/theme';
import type { CleanupResultDTO, SelectionSummaryDTO } from '../rpc/types';
import { BottomActionBar, CLEANUP_RESULT_AUTO_DISMISS_MS } from './BottomActionBar';

const selection = {
  selectedCount: 3,
  selectedBytes: 2048,
  hasNotRecommended: false,
} as unknown as SelectionSummaryDTO;

const emptySelection = {
  selectedCount: 0,
  selectedBytes: 0,
  hasNotRecommended: false,
} as unknown as SelectionSummaryDTO;

const sampleCleanupResult: CleanupResultDTO = {
  trashedItems: [],
  trashedCount: 1,
  freedBytes: 504 * 1024 * 1024,
  skippedProtectedItems: [],
  failedItems: [],
  completedAt: '2026-11-29T15:30:00Z',
};

function renderInPane(layerHeight: number) {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('bottom-dock-layer') ? layerHeight : 0;
  });
  const noop = () => {};
  return render(
    <main className="detail-pane" data-testid="pane">
      <BottomActionBar
        visible
        selection={selection}
        isScanning={false}
        isCleaning={false}
        lastCleanupResult={null}
        celebrationKey={0}
        platform="macos"
        onClearSelection={noop}
        onRequestTrash={noop}
        onDismissResult={noop}
        onOpenHistory={noop}
      />
    </main>,
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Bottom_Dock height variable (需求 11.7)', () => {
  it('writes the measured dock layer height to --dock-height on its parent', () => {
    const { getByTestId } = renderInPane(48);
    expect(getByTestId('pane').style.getPropertyValue('--dock-height')).toBe('48px');
  });

  it('writes 0px when no pill is mounted and clears the variable on unmount', () => {
    const { getByTestId, unmount } = renderInPane(0);
    const pane = getByTestId('pane');
    expect(pane.style.getPropertyValue('--dock-height')).toBe('0px');
    unmount();
    expect(pane.style.getPropertyValue('--dock-height')).toBe('');
  });
});

describe('cleanup result pill auto-dismiss', () => {
  it('auto-dismisses after 10 seconds and pauses while hovered', () => {
    vi.useFakeTimers();
    const onDismissResult = vi.fn();
    const noop = () => {};
    const { getByTestId } = render(
      <main className="detail-pane">
        <BottomActionBar
          visible
          selection={emptySelection}
          isScanning={false}
          isCleaning={false}
          lastCleanupResult={sampleCleanupResult}
          celebrationKey={1}
          platform="macos"
          onClearSelection={noop}
          onRequestTrash={noop}
          onDismissResult={onDismissResult}
          onOpenHistory={noop}
        />
      </main>,
    );

    const pill = getByTestId('cleanup-result-pill');
    act(() => vi.advanceTimersByTime(CLEANUP_RESULT_AUTO_DISMISS_MS - 1));
    expect(onDismissResult).not.toHaveBeenCalled();

    // 悬停期间暂停自动消失
    fireEvent.mouseEnter(pill);
    act(() => vi.advanceTimersByTime(CLEANUP_RESULT_AUTO_DISMISS_MS * 2));
    expect(onDismissResult).not.toHaveBeenCalled();

    // 移出鼠标后重新计时 10 秒自动消失
    fireEvent.mouseLeave(pill);
    act(() => vi.advanceTimersByTime(CLEANUP_RESULT_AUTO_DISMISS_MS - 1));
    expect(onDismissResult).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onDismissResult).toHaveBeenCalledTimes(1);
  });
});

describe('BottomActionBar 3-tier selection states', () => {
  function renderSelectionState(selectionOverride: Partial<SelectionSummaryDTO>) {
    const noop = () => {};
    return render(
      <BottomActionBar
        visible
        selection={{
          selectionRevision: 1,
          selectedCount: 2,
          selectedBytes: 4096,
          hasNotRecommended: false,
          hasReviewSuggested: false,
          ...selectionOverride,
        }}
        isScanning={false}
        isCleaning={false}
        lastCleanupResult={null}
        celebrationKey={0}
        platform="macos"
        onClearSelection={noop}
        onRequestTrash={noop}
        onDismissResult={noop}
        onOpenHistory={noop}
      />,
    );
  }

  it('uses primary calm styling and safe copy for pure recommended selection', () => {
    renderSelectionState({ hasNotRecommended: false, hasReviewSuggested: false });

    const btn = screen.getByTestId('open-trash-confirm-btn');
    expect(btn).toHaveClass('btn-glow-primary');
    expect(btn).not.toHaveClass('btn-glow-danger');
    expect(btn).not.toHaveClass('btn-glow-review');
    expect(btn).toHaveTextContent('安全移入废纸篓');
    expect(screen.getByTestId('selection-status-dot')).toHaveStyle({
      background: RECOMMENDATION_FILL.recommended,
    });
    expect(screen.queryByText('含高风险项')).not.toBeInTheDocument();
  });

  it('uses amber review styling when selection includes reviewSuggested items only', () => {
    renderSelectionState({ hasNotRecommended: false, hasReviewSuggested: true });

    const btn = screen.getByTestId('open-trash-confirm-btn');
    expect(btn).toHaveClass('btn-glow-review');
    expect(btn).not.toHaveClass('btn-glow-primary');
    expect(btn).not.toHaveClass('btn-glow-danger');
    expect(btn).toHaveTextContent('移入废纸篓');
    expect(screen.getByTestId('selection-status-dot')).toHaveStyle({
      background: RECOMMENDATION_FILL.reviewSuggested,
    });
    expect(screen.queryByText('含高风险项')).not.toBeInTheDocument();
  });

  it('uses danger styling and risk badge when selection includes notRecommended items', () => {
    renderSelectionState({ hasNotRecommended: true, hasReviewSuggested: true });

    const btn = screen.getByTestId('open-trash-confirm-btn');
    expect(btn).toHaveClass('btn-glow-danger');
    expect(btn).not.toHaveClass('btn-glow-primary');
    expect(btn).not.toHaveClass('btn-glow-review');
    expect(btn).toHaveTextContent('移入废纸篓');
    expect(screen.getByTestId('selection-status-dot')).toHaveStyle({
      background: RECOMMENDATION_FILL.notRecommended,
    });
    expect(screen.getByText('含高风险项')).toBeInTheDocument();
  });
});
