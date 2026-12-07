import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n';
import type {
  DevCacheExecuteResultDTO,
  DevCachePreviewResultDTO,
  DevCacheScanItemDTO,
  DevCacheSnapshotDTO,
  PlatformKind,
} from '../rpc/types';
import { DevCacheView, type DevCacheViewProps } from './DevCacheView';

function makeItem(overrides: Partial<DevCacheScanItemDTO> = {}): DevCacheScanItemDTO {
  return {
    id: 'devcache:uv:cache',
    toolID: 'uv',
    toolName: 'uv',
    ecosystem: 'python',
    scope: 'globalCache',
    cachePath: '/Users/demo/Library/Caches/uv',
    sizeBytes: 1_500_000_000,
    sizeIsEstimate: true,
    actionKind: 'cliPrune',
    commandPreview: 'uv cache prune',
    status: 'ready',
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<DevCacheSnapshotDTO> = {}): DevCacheSnapshotDTO {
  const items: DevCacheScanItemDTO[] = [
    makeItem({
      id: 'devcache:uv:cache',
      toolID: 'uv',
      toolName: 'uv',
      ecosystem: 'python',
      scope: 'globalCache',
      cachePath: '/Users/demo/Library/Caches/uv',
      sizeBytes: 1_500_000_000,
      sizeIsEstimate: true,
      actionKind: 'cliPrune',
      commandPreview: 'uv cache prune',
      status: 'ready',
    }),
    makeItem({
      id: 'devcache:npm:_cacache',
      toolID: 'npm',
      toolName: 'npm',
      subLabelKey: '_cacache',
      ecosystem: 'javascript',
      scope: 'globalCache',
      cachePath: '/Users/demo/.npm/_cacache',
      sizeBytes: 800_000_000,
      sizeIsEstimate: false,
      actionKind: 'trashDirectory',
      commandPreview: undefined,
      status: 'ready',
    }),
    makeItem({
      id: 'devcache:homebrew:cache',
      toolID: 'homebrew',
      toolName: 'Homebrew',
      ecosystem: 'system',
      scope: 'globalCache',
      cachePath: '/Users/demo/Library/Caches/Homebrew',
      sizeBytes: 300_000_000,
      sizeIsEstimate: true,
      actionKind: 'cliPrune',
      commandPreview: 'brew cleanup --prune=7',
      status: 'cliUnavailable',
      statusReason: 'cliNotFound',
    }),
    makeItem({
      id: 'devcache:pnpm:store',
      toolID: 'pnpm',
      toolName: 'pnpm',
      ecosystem: 'javascript',
      scope: 'globalCache',
      cachePath: '/Users/demo/Library/pnpm/store',
      sizeBytes: 400_000_000,
      sizeIsEstimate: true,
      actionKind: 'cliPrune',
      commandPreview: 'pnpm store prune',
      status: 'runningBlocked',
      statusReason: 'processRunning',
    }),
    makeItem({
      id: 'devcache:pip:cache',
      toolID: 'pip',
      toolName: 'pip',
      ecosystem: 'python',
      scope: 'globalCache',
      cachePath: '/Users/demo',
      sizeBytes: 100_000_000,
      sizeIsEstimate: false,
      actionKind: 'trashDirectory',
      commandPreview: undefined,
      status: 'protected',
      statusReason: 'envPathProtected',
    }),
    makeItem({
      id: 'devcache:bun:cache',
      toolID: 'bun',
      toolName: 'bun',
      ecosystem: 'javascript',
      scope: 'globalCache',
      cachePath: '/Users/demo/.bun/install/cache',
      sizeBytes: 0,
      sizeIsEstimate: false,
      actionKind: 'trashDirectory',
      commandPreview: undefined,
      status: 'empty',
    }),
    makeItem({
      id: 'devcache:cargo-target:demo-app',
      toolID: 'cargoTarget',
      toolName: 'Cargo target',
      projectName: 'demo-app',
      ecosystem: 'rust',
      scope: 'projectBuild',
      cachePath: '/Users/demo/code/demo-app/target',
      sizeBytes: 2_200_000_000,
      sizeIsEstimate: false,
      actionKind: 'trashDirectory',
      commandPreview: undefined,
      status: 'ready',
    }),
  ];

  return {
    snapshotID: 'snap-1',
    scannedAt: '2026-12-07T05:00:00Z',
    items,
    totalBytes: 5_300_000_000,
    readyTrashBytes: 3_000_000_000,
    readyPruneTotalBytes: 1_500_000_000,
    configuredRepoRootCount: 1,
    ...overrides,
  };
}

function renderView(
  overrides: Partial<DevCacheViewProps> = {},
  locale: 'zh-CN' | 'en' = 'en',
  platform: PlatformKind = 'macos',
) {
  const props: DevCacheViewProps = {
    snapshot: makeSnapshot(),
    loading: false,
    error: null,
    platform,
    onRescan: vi.fn(),
    onPreview: vi.fn().mockResolvedValue({
      snapshotID: 'snap-1',
      executableItems: [],
      blockedItems: [],
      trashBytes: 0,
      pruneTotalBytes: 0,
    } satisfies DevCachePreviewResultDTO),
    onExecute: vi.fn().mockResolvedValue({
      snapshotID: 'snap-1',
      results: [],
      totalFreedBytes: 0,
      succeededCount: 0,
      blockedCount: 0,
      failedCount: 0,
      snapshot: makeSnapshot(),
    } satisfies DevCacheExecuteResultDTO),
    onRevealPath: vi.fn(),
    onAddRepoRoot: vi.fn(),
    ...overrides,
  };

  const utils = render(
    <LocaleProvider initialPreference={locale}>
      <DevCacheView {...props} />
    </LocaleProvider>,
  );

  return { ...utils, props };
}

describe('DevCacheView', () => {
  it('renders dual-metric summary cards separately without summing estimated prune bytes into exact trash bytes', () => {
    renderView({
      snapshot: makeSnapshot({
        readyTrashBytes: 3_000_000_000, // 3 GB
        readyPruneTotalBytes: 1_500_000_000, // 1.5 GB
      }),
    });

    const trashCard = screen.getByTestId('devcache-summary-trash');
    const pruneCard = screen.getByTestId('devcache-summary-prune');

    expect(within(trashCard).getByText('3 GB')).toBeInTheDocument();
    expect(within(trashCard).queryByText('4.5 GB')).not.toBeInTheDocument();

    expect(within(pruneCard).getByText('1.5 GB')).toBeInTheDocument();
    expect(within(pruneCard).queryByText('4.5 GB')).not.toBeInTheDocument();
  });

  it('filters both global and project sections by ecosystem tabs', () => {
    renderView();

    // All shows uv, npm, homebrew, cargo target
    expect(screen.getByTestId('devcache-row-devcache:uv:cache')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-row-devcache:npm:_cacache')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-row-devcache:homebrew:cache')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-row-devcache:cargo-target:demo-app')).toBeInTheDocument();

    // Filter Python: uv + pip shown; npm, homebrew, cargo-target hidden
    fireEvent.click(screen.getByTestId('devcache-filter-python'));
    expect(screen.getByTestId('devcache-row-devcache:uv:cache')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-row-devcache:pip:cache')).toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:npm:_cacache')).not.toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:homebrew:cache')).not.toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:cargo-target:demo-app')).not.toBeInTheDocument();

    // Filter JavaScript: npm + pnpm + bun shown; uv and cargo-target hidden
    fireEvent.click(screen.getByTestId('devcache-filter-javascript'));
    expect(screen.getByTestId('devcache-row-devcache:npm:_cacache')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-row-devcache:pnpm:store')).toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:uv:cache')).not.toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:cargo-target:demo-app')).not.toBeInTheDocument();

    // Filter Rust: cargo-target shown; python/js/system hidden
    fireEvent.click(screen.getByTestId('devcache-filter-rust'));
    expect(screen.getByTestId('devcache-row-devcache:cargo-target:demo-app')).toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:uv:cache')).not.toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:npm:_cacache')).not.toBeInTheDocument();

    // Filter System: homebrew shown; rust project hidden
    fireEvent.click(screen.getByTestId('devcache-filter-system'));
    expect(screen.getByTestId('devcache-row-devcache:homebrew:cache')).toBeInTheDocument();
    expect(screen.queryByTestId('devcache-row-devcache:cargo-target:demo-app')).not.toBeInTheDocument();

    // Back to All
    fireEvent.click(screen.getByTestId('devcache-filter-all'));
    expect(screen.getByTestId('devcache-row-devcache:uv:cache')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-row-devcache:cargo-target:demo-app')).toBeInTheDocument();
  });

  it('renders cliPrune badge and command preview vs trashDirectory badge, and disables checkboxes with localized reasons for non-ready states', () => {
    renderView();

    const uvRow = screen.getByTestId('devcache-row-devcache:uv:cache');
    expect(within(uvRow).getByText('CLI Prune')).toBeInTheDocument();
    expect(within(uvRow).getByText('uv cache prune')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-check-devcache:uv:cache')).not.toBeDisabled();

    const npmRow = screen.getByTestId('devcache-row-devcache:npm:_cacache');
    expect(within(npmRow).getByText('Move to Trash')).toBeInTheDocument();
    expect(within(npmRow).getByText('Package cache (_cacache)')).toBeInTheDocument();
    expect(screen.getByTestId('devcache-check-devcache:npm:_cacache')).not.toBeDisabled();

    // cliUnavailable
    const brewRow = screen.getByTestId('devcache-row-devcache:homebrew:cache');
    expect(screen.getByTestId('devcache-check-devcache:homebrew:cache')).toBeDisabled();
    expect(within(brewRow).getByText('Tool executable not found in trusted paths')).toBeInTheDocument();

    // runningBlocked
    const pnpmRow = screen.getByTestId('devcache-row-devcache:pnpm:store');
    expect(screen.getByTestId('devcache-check-devcache:pnpm:store')).toBeDisabled();
    expect(within(pnpmRow).getByText('Tool is currently running; cleanup blocked')).toBeInTheDocument();

    // protected
    const pipRow = screen.getByTestId('devcache-row-devcache:pip:cache');
    expect(screen.getByTestId('devcache-check-devcache:pip:cache')).toBeDisabled();
    expect(
      within(pipRow).getByText('Cache path is in a protected directory or contains an unsafe symlink'),
    ).toBeInTheDocument();

    // empty
    const bunRow = screen.getByTestId('devcache-row-devcache:bun:cache');
    expect(screen.getByTestId('devcache-check-devcache:bun:cache')).toBeDisabled();
    expect(within(bunRow).getByText('Empty')).toBeInTheDocument();
  });

  it('displays project name and exact bytes in Project Build section, and shows Add Code Folder CTA when configuredRepoRootCount is 0', () => {
    const { unmount } = renderView();

    const projectRow = screen.getByTestId('devcache-row-devcache:cargo-target:demo-app');
    expect(within(projectRow).getByText('demo-app')).toBeInTheDocument();
    expect(within(projectRow).getByText('2.2 GB')).toBeInTheDocument();

    unmount();

    const onAddRepoRoot = vi.fn();
    renderView({
      snapshot: makeSnapshot({
        items: [makeItem()],
        configuredRepoRootCount: 0,
      }),
      onAddRepoRoot,
    });

    const cta = screen.getByTestId('devcache-add-repo-root');
    expect(cta).toBeInTheDocument();
    fireEvent.click(cta);
    expect(onAddRepoRoot).toHaveBeenCalledTimes(1);
  });

  it('opens preview modal split into prune commands, trash items, and blocked warnings, then executes and renders result summary banner', async () => {
    const previewResult: DevCachePreviewResultDTO = {
      snapshotID: 'snap-1',
      executableItems: [
        {
          id: 'devcache:uv:cache',
          toolID: 'uv',
          toolName: 'uv',
          ecosystem: 'python',
          scope: 'globalCache',
          cachePath: '/Users/demo/Library/Caches/uv',
          sizeBytes: 1_500_000_000,
          sizeIsEstimate: true,
          actionKind: 'cliPrune',
          commandPreview: 'uv cache prune',
          blocked: false,
        },
        {
          id: 'devcache:npm:_cacache',
          toolID: 'npm',
          toolName: 'npm',
          subLabelKey: '_cacache',
          ecosystem: 'javascript',
          scope: 'globalCache',
          cachePath: '/Users/demo/.npm/_cacache',
          sizeBytes: 800_000_000,
          sizeIsEstimate: false,
          actionKind: 'trashDirectory',
          blocked: false,
        },
      ],
      blockedItems: [
        {
          id: 'devcache:cargo-target:demo-app',
          toolID: 'cargoTarget',
          toolName: 'Cargo target',
          projectName: 'demo-app',
          ecosystem: 'rust',
          scope: 'projectBuild',
          cachePath: '/Users/demo/code/demo-app/target',
          sizeBytes: 2_200_000_000,
          sizeIsEstimate: false,
          actionKind: 'trashDirectory',
          blocked: true,
          statusReason: 'processRunning',
        },
      ],
      trashBytes: 800_000_000,
      pruneTotalBytes: 1_500_000_000,
    };

    const executeResult: DevCacheExecuteResultDTO = {
      snapshotID: 'snap-1',
      results: [
        {
          id: 'devcache:uv:cache',
          toolID: 'uv',
          toolName: 'uv',
          actionKind: 'cliPrune',
          status: 'succeeded',
          beforeBytes: 1_500_000_000,
          afterBytes: 900_000_000,
          freedBytes: 600_000_000,
        },
        {
          id: 'devcache:npm:_cacache',
          toolID: 'npm',
          toolName: 'npm',
          subLabelKey: '_cacache',
          actionKind: 'trashDirectory',
          status: 'succeeded',
          beforeBytes: 800_000_000,
          afterBytes: 0,
          freedBytes: 800_000_000,
        },
      ],
      totalFreedBytes: 1_400_000_000,
      succeededCount: 2,
      blockedCount: 0,
      failedCount: 0,
      snapshot: makeSnapshot({
        snapshotID: 'snap-2',
        readyTrashBytes: 2_200_000_000,
        readyPruneTotalBytes: 900_000_000,
      }),
    };

    const onPreview = vi.fn().mockResolvedValue(previewResult);
    const onExecute = vi.fn().mockResolvedValue(executeResult);
    const onNotify = vi.fn();

    renderView({ onPreview, onExecute, onNotify });

    // Select all ready items and click Clean Selected
    fireEvent.click(screen.getByTestId('devcache-select-all'));
    fireEvent.click(screen.getByTestId('devcache-clean-selected'));

    await waitFor(() => {
      expect(onPreview).toHaveBeenCalledWith(
        'snap-1',
        expect.arrayContaining([
          'devcache:uv:cache',
          'devcache:npm:_cacache',
          'devcache:cargo-target:demo-app',
        ]),
      );
    });

    const modal = await screen.findByTestId('devcache-preview-modal');
    expect(modal).toHaveAttribute('role', 'dialog');
    expect(modal).toHaveAttribute('aria-modal', 'true');

    // Prune section
    const pruneSection = within(modal).getByTestId('devcache-preview-prune-section');
    expect(within(pruneSection).getByText(/Official Prune Command/i)).toBeInTheDocument();
    expect(within(pruneSection).getByText(/does not move files to Trash/i)).toBeInTheDocument();
    expect(within(pruneSection).getByText('uv cache prune')).toBeInTheDocument();

    // Trash section
    const trashSection = within(modal).getByTestId('devcache-preview-trash-section');
    expect(within(trashSection).getByText(/Move to Trash/i)).toBeInTheDocument();
    expect(within(trashSection).getByText(/restored anytime/i)).toBeInTheDocument();
    expect(within(trashSection).getByText('800 MB')).toBeInTheDocument();

    // Blocked warnings section
    const blockedSection = within(modal).getByTestId('devcache-preview-blocked-section');
    expect(within(blockedSection).getByText(/1 blocked item will be skipped/i)).toBeInTheDocument();
    expect(
      within(blockedSection).getByText('Tool is currently running; cleanup blocked'),
    ).toBeInTheDocument();

    // Confirm execution
    fireEvent.click(within(modal).getByTestId('devcache-preview-confirm'));

    await waitFor(() => {
      expect(onExecute).toHaveBeenCalledWith('snap-1', [
        'devcache:uv:cache',
        'devcache:npm:_cacache',
      ]);
    });

    // Modal closes and lightweight toast notification fires with totalFreedBytes (1.4 GB)
    await waitFor(() => {
      expect(screen.queryByTestId('devcache-preview-modal')).not.toBeInTheDocument();
    });

    expect(screen.queryByTestId('devcache-result-banner')).not.toBeInTheDocument();
    expect(onNotify).toHaveBeenCalledTimes(1);
    const toastMessage = onNotify.mock.calls[0]?.[0] as string;
    expect(toastMessage).toContain('1.4 GB');
    expect(toastMessage).toContain('2 succeeded');
  });

  it('closes preview modal on Escape key and supports reveal path action', async () => {
    const onRevealPath = vi.fn();
    const onPreview = vi.fn().mockResolvedValue({
      snapshotID: 'snap-1',
      executableItems: [
        {
          id: 'devcache:uv:cache',
          toolID: 'uv',
          toolName: 'uv',
          ecosystem: 'python',
          scope: 'globalCache',
          cachePath: '/Users/demo/Library/Caches/uv',
          sizeBytes: 1_500_000_000,
          sizeIsEstimate: true,
          actionKind: 'cliPrune',
          commandPreview: 'uv cache prune',
          blocked: false,
        },
      ],
      blockedItems: [],
      trashBytes: 0,
      pruneTotalBytes: 1_500_000_000,
    } satisfies DevCachePreviewResultDTO);

    renderView({ onRevealPath, onPreview });

    fireEvent.click(screen.getByTestId('devcache-reveal-devcache:uv:cache'));
    expect(onRevealPath).toHaveBeenCalledWith('snap-1', 'devcache:uv:cache');

    fireEvent.click(screen.getByTestId('devcache-clean-single-devcache:uv:cache'));
    await screen.findByTestId('devcache-preview-modal');

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('devcache-preview-modal')).not.toBeInTheDocument();
    });
  });
});
