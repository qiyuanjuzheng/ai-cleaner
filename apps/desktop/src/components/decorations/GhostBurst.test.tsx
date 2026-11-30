import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DARK_THEME, KIROWEEN_THEME, LIGHT_THEME } from '../../lib/themes';
import { ParticleBurst, resolveCelebration } from '../CelebrationBurst';
import { BURST_GHOSTS, GHOST_RISE_MS, GhostBurst } from './GhostBurst';

/**
 * Kiroween 小幽灵清理成功效果。
 * **Validates: Requirements 6.11, 6.15**
 */

function stubReducedMotion(reduced: boolean) {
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GhostBurst (需求 6.11、6.15)', () => {
  it('is the Kiroween celebration; other themes keep the particle burst', () => {
    expect(resolveCelebration(KIROWEEN_THEME)).toBe(GhostBurst);
    expect(resolveCelebration(LIGHT_THEME)).toBe(ParticleBurst);
    expect(resolveCelebration(DARK_THEME)).toBe(ParticleBurst);
  });

  it('renders 5–7 staggered ghosts that finish within 1.2 s', () => {
    stubReducedMotion(false);
    render(<GhostBurst burstKey={3} />);
    const burst = screen.getByTestId('cleanup-celebration');
    expect(burst).toHaveAttribute('data-celebration', 'ghosts');
    expect(burst).toHaveAttribute('aria-hidden', 'true');
    expect(burst).toHaveAttribute('data-burst', '3');
    const ghosts = screen.getAllByTestId('kw-burst-ghost');
    expect(ghosts.length).toBeGreaterThanOrEqual(5);
    expect(ghosts.length).toBeLessThanOrEqual(7);
    expect(new Set(ghosts.map((g) => g.style.animationDelay)).size).toBeGreaterThan(1);
    expect(Math.max(...BURST_GHOSTS.map((g) => g.delay)) + GHOST_RISE_MS).toBeLessThanOrEqual(1200);
    for (const ghost of ghosts) expect(ghost.querySelector('svg path')).not.toBeNull();
  });

  it('renders exactly one static ghost under Reduced_Motion', () => {
    stubReducedMotion(true);
    render(<GhostBurst burstKey={1} />);
    const ghosts = screen.getAllByTestId('kw-burst-ghost');
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]).toHaveClass('kw-burst-ghost-static');
  });
});
