import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelectionSummaryDTO } from '../rpc/types';
import { BottomActionBar } from './BottomActionBar';

const selection = {
  selectedCount: 3,
  selectedBytes: 2048,
  hasNotRecommended: false,
} as unknown as SelectionSummaryDTO;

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

afterEach(() => vi.restoreAllMocks());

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
