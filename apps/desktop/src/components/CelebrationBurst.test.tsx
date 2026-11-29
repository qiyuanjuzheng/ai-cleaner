import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ComponentProps } from 'react';
import type { CleanupResultDTO, SelectionSummaryDTO } from '../rpc/types';
import { KIROWEEN_THEME, LIGHT_THEME, themeDefinitionForKey } from '../lib/themes';
import { BottomActionBar } from './BottomActionBar';
import { ParticleBurst, resolveCelebration } from './CelebrationBurst';
import type { CelebrationProps } from './CelebrationBurst';

const success = {
  trashedCount: 2,
  freedBytes: 4096,
  skippedProtectedItems: [],
  failedItems: [],
} as unknown as CleanupResultDTO;

const emptySelection = {
  selectedCount: 0,
  selectedBytes: 0,
  hasNotRecommended: false,
} as unknown as SelectionSummaryDTO;

function bar(overrides: Partial<ComponentProps<typeof BottomActionBar>>) {
  const noop = () => {};
  return (
    <BottomActionBar
      visible
      selection={emptySelection}
      isScanning={false}
      isCleaning={false}
      lastCleanupResult={success}
      celebrationKey={1}
      platform="macos"
      onClearSelection={noop}
      onRequestTrash={noop}
      onDismissResult={noop}
      onOpenHistory={noop}
      {...overrides}
    />
  );
}

function GhostCelebration({ burstKey }: CelebrationProps) {
  return <div data-testid="custom-celebration" data-burst={burstKey} />;
}

describe('cleanup celebration hook point (需求 9.11)', () => {
  it('renders the default particle burst inside the dock-pattern result pill', () => {
    render(bar({}));
    const pill = screen.getByTestId('cleanup-result-pill');
    expect(pill).toHaveClass('motion-dock');
    expect(pill).toHaveAttribute('data-state', 'open');
    const burst = screen.getByTestId('cleanup-celebration');
    expect(burst).toHaveAttribute('data-celebration', 'particles');
    expect(burst).toHaveAttribute('aria-hidden', 'true');
    expect(burst.querySelectorAll('.sparkle-dot').length).toBeGreaterThan(0);
  });

  it('lets a theme replace the celebration and remounts it per cleanup', () => {
    const { rerender } = render(bar({ celebration: GhostCelebration }));
    expect(screen.queryByTestId('cleanup-celebration')).toBeNull();
    const first = screen.getByTestId('custom-celebration');
    expect(first).toHaveAttribute('data-burst', '1');

    rerender(bar({ celebration: GhostCelebration, celebrationKey: 2 }));
    const second = screen.getByTestId('custom-celebration');
    expect(second).not.toBe(first);
    expect(second).toHaveAttribute('data-burst', '2');
  });

  it('skips the celebration when the cleanup had failures', () => {
    render(
      bar({
        lastCleanupResult: {
          ...success,
          failedItems: [{ item: { id: 'x', preferredTitle: 'x' }, reason: 'busy' }],
        } as unknown as CleanupResultDTO,
      })
    );
    expect(screen.queryByTestId('cleanup-celebration')).toBeNull();
  });

  it('resolves the theme celebration with the particle burst as fallback', () => {
    expect(resolveCelebration(undefined)).toBe(ParticleBurst);
    expect(resolveCelebration(themeDefinitionForKey('light'))).toBe(ParticleBurst);
    expect(resolveCelebration({ ...LIGHT_THEME, celebration: GhostCelebration })).toBe(GhostCelebration);
    expect(themeDefinitionForKey('kiroween')).toBe(KIROWEEN_THEME);
  });
});
