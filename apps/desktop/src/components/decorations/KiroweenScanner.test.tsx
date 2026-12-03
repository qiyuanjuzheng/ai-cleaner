import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveTheme } from '../../lib/themeState';
import type { ScanProgressNotification } from '../../rpc/types';
import { OrbitalScannerHero } from '../OrbitalScannerHero';
import { ScanReadyHero } from '../ScanReadyHero';
import { KIRO_MARK_BODY_PATH, KIRO_MARK_EYES } from './ghost';
import { GhostOrbits, ORBIT_GHOSTS } from './KiroweenScanner';

/**
 * Kiro 幽灵就绪主角与幽灵轨道扫描器。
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
  const renderScanner = (p: ScanProgressNotification | null = scanning) =>
    render(<OrbitalScannerHero progress={p} effectiveTheme={kiroween.scheme} themeKey={kiroween.key} onCancel={noop} />);
  it('shows a centred Kiro ghost, a scanning arc and 4 orbiting ghosts instead of rings', () => {
    const { container } = renderScanner();
    expect(screen.getAllByTestId('kw-hero-ghost')).toHaveLength(1);
    expect(screen.getByTestId('kw-hero-ghost')).toHaveClass('small');
    expect(screen.getByTestId('kw-scan-arc')).toBeInTheDocument();
    expect(container.querySelector('.orbital-ring-outer')).toBeNull();
    expect(container.querySelector('.orbital-ring-inner')).toBeNull();
    expect(container.querySelector('.kw-hero-ghost path')?.getAttribute('d')).toBe(KIRO_MARK_BODY_PATH);
    expect(screen.getAllByTestId('kw-orbit-ghost')).toHaveLength(ORBIT_GHOSTS.length);
    expect(ORBIT_GHOSTS.length).toBeGreaterThanOrEqual(3);
  });
  it('draws the official Kiro mark in orbit ghosts and flapping wings in orbit bats, all facing their travel direction', () => {
    const { container } = render(<GhostOrbits />);
    expect(container.querySelector('.kw-hero-ghost .kw-ghost-tail')).toBeNull();
    const eyes = [...container.querySelectorAll('.kw-hero-ghost .kw-ghost-eye')];
    expect(eyes.map((e) => e.getAttribute('d'))).toEqual([...KIRO_MARK_EYES]);
    const expectedGhosts = ORBIT_GHOSTS.filter((g) => g.kind === 'ghost').length;
    const expectedBats = ORBIT_GHOSTS.filter((g) => g.kind === 'bat').length;
    const ghostSvgs = container.querySelectorAll('.kw-orbit-ghost');
    const batSvgs = container.querySelectorAll('.kw-orbit-bat');
    expect(ghostSvgs).toHaveLength(expectedGhosts);
    expect(batSvgs).toHaveLength(expectedBats);
    expect(expectedBats).toBeGreaterThanOrEqual(2);
    for (const svg of ghostSvgs) {
      expect(svg.querySelector('path')?.getAttribute('d')).toBe(KIRO_MARK_BODY_PATH);
      expect(svg.querySelectorAll('.kw-orbit-eye')).toHaveLength(2);
    }
    for (const svg of batSvgs) {
      expect(svg.querySelector('.kw-bat-wing-l')).not.toBeNull();
      expect(svg.querySelector('.kw-bat-wing-r')).not.toBeNull();
    }
    expect(container.querySelectorAll('.kw-orbit-face')).toHaveLength(ORBIT_GHOSTS.length);
  });
  it('gives the orbiting ghosts distinct radii, speeds and phases', () => {
    renderScanner();
    const orbits = screen.getAllByTestId('kw-orbit-ghost');
    expect(new Set(ORBIT_GHOSTS.map((g) => g.rx)).size).toBe(ORBIT_GHOSTS.length);
    expect(new Set(ORBIT_GHOSTS.map((g) => g.duration)).size).toBe(ORBIT_GHOSTS.length);
    expect(new Set(ORBIT_GHOSTS.map((g) => g.phase)).size).toBe(ORBIT_GHOSTS.length);
    expect(orbits.map((o) => o.style.getPropertyValue('--kw-dur'))).toEqual(ORBIT_GHOSTS.map((g) => `${g.duration}s`));
    expect(orbits.map((o) => o.style.getPropertyValue('--kw-rx'))).toEqual(ORBIT_GHOSTS.map((g) => `${g.rx}px`));
    const staticXs = orbits.map((o) => Number.parseInt(o.style.getPropertyValue('--kw-static-x'), 10));
    const staticYs = orbits.map((o) => Number.parseInt(o.style.getPropertyValue('--kw-static-y'), 10));
    expect(staticXs.some((x) => x < 0)).toBe(true);
    expect(staticXs.some((x) => x > 0)).toBe(true);
    expect(staticYs.some((y) => y < 0)).toBe(true);
    expect(staticYs.some((y) => y > 0)).toBe(true);
  });
  it('draws the decorative parts aria-hidden', () => {
    const { container } = renderScanner();
    expect(container.querySelector('.orbital-ring-wrap')).toHaveAttribute('aria-hidden', 'true');
  });
  it('connects the stage capsules with a progress line (done / active / pending)', () => {
    const at = (stage: ScanProgressNotification['stage']) =>
      ({ ...scanning, stage }) as unknown as ScanProgressNotification;
    const { rerender } = renderScanner(at('scanningClients'));
    const states = () => screen.getAllByTestId('kw-stage-link').map((l) => l.dataset.state);
    expect(states()).toEqual(['active', 'pending']);
    rerender(
      <OrbitalScannerHero progress={at('analyzingCacheFiles')} effectiveTheme="dark" themeKey="kiroween" onCancel={noop} />
    );
    expect(states()).toEqual(['done', 'active']);
    rerender(
      <OrbitalScannerHero progress={at('tallyingCleanableSpace')} effectiveTheme="dark" themeKey="kiroween" onCancel={noop} />
    );
    expect(states()).toEqual(['done', 'done']);
  });
  it('uses the dark client logo variant', async () => {
    expect(kiroween.scheme).toBe('dark');
    const { container } = renderScanner();
    await waitFor(() => expect(container.querySelector('.ticker-card img')).not.toBeNull());
    expect(container.querySelector('.ticker-card img')).toHaveAttribute('src', '/client-logos/cursor-dark.png');
  });
  it('renders the logo broom scanner with no ghosts or Kiroween links in other themes', () => {
    for (const key of ['light', 'dark'] as const) {
      const { unmount } = render(
        <OrbitalScannerHero progress={scanning} effectiveTheme={key} themeKey={key} onCancel={noop} />
      );
      expect(screen.queryAllByTestId('kw-orbit-ghost')).toHaveLength(0);
      expect(screen.queryByTestId('kw-hero-ghost')).toBeNull();
      expect(screen.queryByTestId('kw-scan-arc')).toBeNull();
      expect(screen.queryAllByTestId('kw-stage-link')).toHaveLength(0);
      expect(screen.getByTestId('logo-broom-stage')).toHaveAttribute('data-scanning', 'true');
      unmount();
    }
  });
});
describe('ScanReadyHero in Kiroween (需求 6.9)', () => {
  const renderReady = (themeKey?: 'light' | 'dark' | 'kiroween') =>
    render(
      <ScanReadyHero themeKey={themeKey} platform="macos" onStartScan={noop} />
    );
  it('renders the Kiro ghost hero inside the start button', () => {
    renderReady('kiroween');
    const button = screen.getByTestId('start-scan-button');
    expect(button).toHaveAttribute('data-kiro-ghost');
    const ghost = screen.getByTestId('kw-hero-ghost');
    expect(button).toContainElement(ghost);
    expect(ghost).toHaveAttribute('aria-hidden', 'true');
    expect(ghost.querySelectorAll('.kw-ghost-eye')).toHaveLength(2);
    expect(ghost.querySelector('path')?.getAttribute('d')).toBe(KIRO_MARK_BODY_PATH);
    expect(screen.queryByTestId('kw-pumpkin')).toBeNull();
    expect(button).toHaveTextContent('开始扫描');
    expect(screen.getByRole('button', { name: /开始扫描/ })).toBe(button);
  });
  it('still starts the scan on click', () => {
    const onStartScan = vi.fn();
    render(
      <ScanReadyHero themeKey="kiroween" platform="macos" onStartScan={onStartScan} />
    );
    fireEvent.click(screen.getByTestId('start-scan-button'));
    expect(onStartScan).toHaveBeenCalledTimes(1);
  });
  it('leaves the ready orb unchanged in other themes', () => {
    for (const key of ['light', 'dark', undefined] as const) {
      const { unmount } = renderReady(key);
      expect(screen.getByTestId('start-scan-button')).not.toHaveAttribute('data-kiro-ghost');
      expect(screen.queryByTestId('kw-hero-ghost')).toBeNull();
      unmount();
    }
  });
  it('stops all hero loops under Reduced_Motion', () => {
    const styles = resolve(__dirname, '../../styles');
    const motion = readFileSync(resolve(styles, 'motion.css'), 'utf8');
    const reduced = motion.slice(motion.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const selector of [
      '.kw-ghost-float',
      '.kw-ghost-glow',
      '.kw-ghost-shadow',
      '.kw-ghost-eyes',
      '.kw-scan-arc',
      '.kw-orbit-x',
      '.kw-orbit-y',
    ]) {
      expect(reduced).toContain(selector);
    }
  });
});
