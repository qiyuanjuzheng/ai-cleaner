import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { ScanProgressNotification } from '../rpc/types';
import {
  buildCurvedHeadPath,
  buildCurvedNotchPath,
  createLogoBroomState,
  sampleTapFlickKinematics,
  STATIC_HEAD_PATH,
  stepLogoBroomState,
  TAP_FLICK_CYCLE_S,
} from '../lib/logoBroomPhysics';
import { ItemListView } from '../views/ItemListView';
import { LogoScanBroom } from './LogoScanBroom';

describe('logoBroomPhysics (方案 03 轻点探扫 3D 物理模型)', () => {
  it('samples finite two-tap and flick kinematics across a full cycle', () => {
    let maxTap = 0;
    let minTheta = 0;
    for (let i = 0; i < 200; i += 1) {
      const k = sampleTapFlickKinematics(i / 200);
      expect(Number.isFinite(k.theta)).toBe(true);
      expect(Number.isFinite(k.tx)).toBe(true);
      expect(Number.isFinite(k.ty)).toBe(true);
      maxTap = Math.max(maxTap, k.tapPress);
      minTheta = Math.min(minTheta, k.theta);
    }
    expect(maxTap).toBeGreaterThan(0.9);
    expect(minTheta).toBeLessThan(-14);
  });

  it('generates valid curved bristle & notch paths without NaN and matches static path at rest', () => {
    expect(buildCurvedHeadPath(0, 0, 0)).toBe(STATIC_HEAD_PATH);
    const curved = buildCurvedHeadPath(-16, 0.08, 0.4);
    const notch = buildCurvedNotchPath(117, 165, 113, 195, -16, 0.08, 0.4);
    expect(curved).not.toContain('NaN');
    expect(notch).not.toContain('NaN');
    expect(curved).not.toBe(STATIC_HEAD_PATH);
  });

  it('smoothly blends scanBlend 0 → 1 → 0 with launch ripple and bounded spring bend', () => {
    const state = createLogoBroomState(false);
    expect(state.scanBlend).toBe(0);

    // 悬停预热
    for (let i = 0; i < 20; i += 1) {
      stepLogoBroomState(state, 1 / 60, { scanning: false, hovering: true, ptrX: 0.5, ptrY: -0.3 });
    }
    expect(state.hoverMix).toBeGreaterThan(0.5);

    // 切换进入扫描：触发启动脉冲并平滑过渡到 scanBlend = 1
    stepLogoBroomState(state, 1 / 60, { scanning: true, hovering: true, ptrX: 0.5, ptrY: -0.3 });
    expect(state.launchAge).toBeLessThan(0.2);

    let minBend = 0;
    for (let i = 0; i < Math.ceil(TAP_FLICK_CYCLE_S * 60); i += 1) {
      stepLogoBroomState(state, 1 / 60, { scanning: true, hovering: false, ptrX: 0, ptrY: 0 });
      expect(Number.isFinite(state.bend)).toBe(true);
      minBend = Math.min(minBend, state.bend);
    }
    expect(state.scanBlend).toBe(1);
    expect(minBend).toBeLessThan(-8);

    // 取消扫描：平滑回落到 scanBlend = 0
    for (let i = 0; i < 45; i += 1) {
      stepLogoBroomState(state, 1 / 60, { scanning: false, hovering: false, ptrX: 0, ptrY: 0 });
    }
    expect(state.scanBlend).toBe(0);
  });
});

describe('LogoScanBroom & ItemListView seamless Ready ⇄ Scanning transition', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const noop = () => {};
  const scanProgress = {
    stage: 'scanningClients',
    scannedFileCount: 8,
    cleanableBytes: 4096,
    clients: [],
  } as unknown as ScanProgressNotification;

  function viewProps(overrides: Partial<ComponentProps<typeof ItemListView>>): ComponentProps<typeof ItemListView> {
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
      isScanning: false,
      isCleaning: false,
      scanProgress: null,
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
      themeKey: 'light',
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

  it('keeps the exact same LogoScanBroom DOM node mounted across Ready → Scanning → Ready', () => {
    const onStartScan = vi.fn();
    const onCancelScan = vi.fn();
    const { rerender } = render(<ItemListView {...viewProps({ onStartScan, onCancelScan })} />);

    expect(screen.getByTestId('scan-ready-hero')).toBeInTheDocument();
    const broomStage = screen.getByTestId('logo-broom-stage');
    expect(broomStage).toHaveAttribute('data-scanning', 'false');

    fireEvent.click(screen.getByTestId('start-scan-button'));
    expect(onStartScan).toHaveBeenCalledTimes(1);

    // 切入扫描中：Logo 舞台保持同一 DOM 实例不卸载，仅切换 data-scanning
    rerender(<ItemListView {...viewProps({ isScanning: true, scanProgress, onStartScan, onCancelScan })} />);
    expect(screen.getByTestId('orbital-scanner-hero')).toBeInTheDocument();
    expect(screen.getByTestId('logo-broom-stage')).toBe(broomStage);
    expect(broomStage).toHaveAttribute('data-scanning', 'true');

    // 取消返回等待态：同一 DOM 实例柔顺回归待机
    fireEvent.click(screen.getByTestId('cancel-scan-button'));
    expect(onCancelScan).toHaveBeenCalledTimes(1);
    rerender(<ItemListView {...viewProps({ isScanning: false, scanProgress: null, onStartScan, onCancelScan })} />);
    expect(screen.getByTestId('scan-ready-hero')).toBeInTheDocument();
    expect(screen.getByTestId('logo-broom-stage')).toBe(broomStage);
    expect(broomStage).toHaveAttribute('data-scanning', 'false');
  });

  it('renders static official logo path without starting rAF under prefers-reduced-motion', () => {
    const rafSpy = vi.fn(() => 1);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('reduce'),
      addEventListener() {},
      removeEventListener() {},
    }));

    const { container } = render(<LogoScanBroom scanning />);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-head]')?.getAttribute('d')).toBe(STATIC_HEAD_PATH);
  });
});
