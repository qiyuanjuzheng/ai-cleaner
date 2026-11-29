import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveTheme } from '../../lib/themeState';
import type { ScanProgressNotification } from '../../rpc/types';
import { OrbitalScannerHero } from '../OrbitalScannerHero';
import { ScanReadyHero } from '../ScanReadyHero';
import { ORBIT_BATS } from './KiroweenScanner';

/**
 * 南瓜灯扫描光球与蝙蝠轨道扫描器。
 * **Validates: Requirements 6.6, 6.9, 6.10**
 */

const scanning = {
  stage: 'scanningClients',
  scannedFileCount: 3,
  cleanableBytes: 1024,
  clients: [{ id: 'cursor', name: 'Cursor', state: 'measured', cleanableBytes: 1024, itemCount: 2 }],
} as unknown as ScanProgressNotification;

const noop = () => {};
const kiroween = resolveTheme('kiroween', 'light', false);

describe('OrbitalScannerHero in Kiroween (需求 6.6、6.10)', () => {
  it('replaces both orbital rings with 3 bats on distinct radii and speeds', () => {
    const { container } = render(
      <OrbitalScannerHero progress={scanning} effectiveTheme={kiroween.scheme} themeKey={kiroween.key} onCancel={noop} />
    );
    const bats = screen.getAllByTestId('kw-orbit-bat');
    expect(bats).toHaveLength(3);
    expect(container.querySelector('.orbital-ring-outer')).toBeNull();
    expect(container.querySelector('.orbital-ring-inner')).toBeNull();
    expect(new Set(ORBIT_BATS.map((b) => b.inset)).size).toBe(3);
    expect(new Set(ORBIT_BATS.map((b) => b.duration)).size).toBe(3);
    expect(bats.map((b) => b.style.getPropertyValue('--kw-orbit-dur'))).toEqual(ORBIT_BATS.map((b) => b.duration));
  });

  it('uses the dark client logo variant', () => {
    expect(kiroween.scheme).toBe('dark');
    const { container } = render(
      <OrbitalScannerHero progress={scanning} effectiveTheme={kiroween.scheme} themeKey={kiroween.key} onCancel={noop} />
    );
    expect(container.querySelector('.ticker-card img')).toHaveAttribute('src', '/client-logos/cursor-dark.png');
  });

  it('keeps the orbital rings and no bats in other themes', () => {
    for (const key of ['light', 'dark'] as const) {
      const { container, unmount } = render(
        <OrbitalScannerHero progress={scanning} effectiveTheme={key} themeKey={key} onCancel={noop} />
      );
      expect(screen.queryAllByTestId('kw-orbit-bat')).toHaveLength(0);
      expect(container.querySelector('.orbital-ring-outer')).not.toBeNull();
      expect(container.querySelector('.orbital-ring-inner')).not.toBeNull();
      unmount();
    }
  });
});

describe('ScanReadyHero in Kiroween (需求 6.9)', () => {
  const renderReady = (themeKey?: 'light' | 'dark' | 'kiroween') =>
    render(
      <ScanReadyHero themeKey={themeKey} historicalFreedBytes={0} platform="macos" onStartScan={noop} onOpenHistory={noop} />
    );

  it('renders the carved jack-o-lantern face on the ready orb', () => {
    renderReady('kiroween');
    const orb = screen.getByTestId('start-scan-button');
    expect(orb).toHaveAttribute('data-lantern');
    expect(screen.getByTestId('kw-lantern-face')).toHaveAttribute('aria-hidden', 'true');
    expect(orb).toHaveTextContent('开始扫描');
  });

  it('leaves the ready orb unchanged in other themes', () => {
    for (const key of ['light', 'dark', undefined] as const) {
      const { unmount } = renderReady(key);
      expect(screen.getByTestId('start-scan-button')).not.toHaveAttribute('data-lantern');
      expect(screen.queryByTestId('kw-lantern-face')).toBeNull();
      unmount();
    }
  });

  it('scopes the candle flicker to Kiroween and stops it under Reduced_Motion', () => {
    const styles = resolve(__dirname, '../../styles');
    const decorations = readFileSync(resolve(styles, 'decorations.css'), 'utf8');
    const motion = readFileSync(resolve(styles, 'motion.css'), 'utf8');
    expect(decorations).toMatch(/:root\[data-theme-key='kiroween'\] \.ready-orb-btn\[data-lantern\]::before\s*\{[^}]*animation: kw-lantern-flicker/);
    const reduced = motion.slice(motion.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const selector of ['.kw-lantern-face', '.ready-orb-btn[data-lantern]::before', '.kw-bat-orbit']) {
      expect(reduced).toContain(selector);
    }
  });
});
