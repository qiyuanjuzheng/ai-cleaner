import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n/localeController';
import type { ClientSummaryDTO, ReportSummaryDTO, ScanCategory } from '../rpc/types';
import { SafeCleanView, type SafeCleanViewProps } from './SafeCleanView';

function makeClient(id: string, name: string): ClientSummaryDTO {
  return {
    id,
    name,
    symbolName: 'terminal',
    accentToken: id,
    kind: 'builtInClient',
    itemCount: 3,
    totalSizeBytes: 500_000_000,
    recommendedSizeBytes: 500_000_000,
    reviewSuggestedSizeBytes: 0,
    protectedSizeBytes: 0,
  };
}

function makeReportSummary(overrides: Partial<ReportSummaryDTO> = {}): ReportSummaryDTO {
  return {
    scannedAt: '2026-12-08T10:00:00Z',
    totalBuiltInProfilesCount: 40,
    detectedBuiltInClientsCount: 3,
    skippedProtectedCount: 6,
    totalSizeBytes: 1_700_000_000,
    recommendedSizeBytes: 1_700_000_000,
    reviewSuggestedSizeBytes: 0,
    protectedSizeBytes: 0,
    totalDiskFootprintBytes: 1_700_000_000,
    totalItemCount: 15,
    totalRecommendedCount: 15,
    totalReviewSuggestedCount: 0,
    totalProtectedItemCount: 0,
    safeBuckets: [
      {
        category: 'cache',
        itemCount: 10,
        totalBytes: 1_500_000_000,
        clientIds: ['cursor', 'claude-code'],
      },
      {
        category: 'logs',
        itemCount: 5,
        totalBytes: 200_000_000,
        clientIds: ['cursor', 'codex', 'windsurf', 'trae', 'zed'],
      },
    ],
    preservedSessionCount: 14,
    ...overrides,
  };
}

function makeProps(overrides: Partial<SafeCleanViewProps> = {}): SafeCleanViewProps {
  return {
    reportSummary: makeReportSummary(),
    clients: [
      makeClient('cursor', 'Cursor'),
      makeClient('claude-code', 'Claude Code'),
      makeClient('codex', 'Codex'),
      makeClient('windsurf', 'Windsurf'),
      makeClient('trae', 'Trae'),
      makeClient('zed', 'Zed'),
    ],
    enabledCategories: new Set<ScanCategory>(['cache', 'logs']),
    isScanning: false,
    isCleaning: false,
    platform: 'macos',
    effectiveTheme: 'light',
    onToggleCategory: vi.fn(),
    onStartSafeClean: vi.fn(),
    onInspectBucket: vi.fn(),
    onInspectReviewSuggested: vi.fn(),
    onSwitchToDetails: vi.fn(),
    onRescan: vi.fn(),
    ...overrides,
  };
}

describe('SafeCleanView', () => {
  it('renders bucket cards (cache, logs), hero total size, and primary CTA', () => {
    const onStartSafeClean = vi.fn();
    const onSwitchToDetails = vi.fn();
    render(<SafeCleanView {...makeProps({ onStartSafeClean, onSwitchToDetails })} />);

    const modeOverview = screen.getByTestId('safe-clean-mode-overview');
    const modeDetails = screen.getByTestId('safe-clean-mode-details');
    expect(modeOverview).toHaveClass('active');
    expect(modeDetails).not.toHaveClass('active');
    fireEvent.click(modeDetails);
    expect(onSwitchToDetails).toHaveBeenCalledTimes(1);

    expect(screen.getByTestId('safe-clean-hero-amount')).toHaveTextContent('1.7 GB');
    const primaryBtn = screen.getByTestId('safe-clean-primary-btn');
    expect(primaryBtn).toHaveClass('btn-glow-primary');
    expect(primaryBtn).toBeEnabled();
    expect(primaryBtn).toHaveTextContent('安全清理 1.7 GB');
    fireEvent.click(primaryBtn);
    expect(onStartSafeClean).toHaveBeenCalledTimes(1);

    const cacheCard = screen.getByTestId('safe-bucket-card-cache');
    expect(cacheCard).toHaveTextContent('应用缓存');
    expect(cacheCard).toHaveTextContent('1.5 GB');
    expect(cacheCard).toHaveTextContent('10 项');
    expect(cacheCard).toHaveTextContent('Cursor');
    expect(cacheCard).toHaveTextContent('Claude Code');

    const logsCard = screen.getByTestId('safe-bucket-card-logs');
    expect(logsCard).toHaveTextContent('运行日志');
    expect(logsCard).toHaveTextContent('200 MB');
    expect(logsCard).toHaveTextContent('5 项');
    expect(logsCard).toHaveTextContent('等 2 款');
  });

  it('toggles category checkbox and disables primary CTA when enabledCategories is empty', () => {
    const onToggleCategory = vi.fn();
    const { rerender } = render(<SafeCleanView {...makeProps({ onToggleCategory })} />);

    const logsCheckbox = screen.getByTestId('safe-bucket-checkbox-logs');
    expect(logsCheckbox).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(logsCheckbox);
    expect(onToggleCategory).toHaveBeenCalledWith('logs');

    rerender(
      <SafeCleanView
        {...makeProps({
          enabledCategories: new Set<ScanCategory>(['cache']),
          onToggleCategory,
        })}
      />
    );
    expect(screen.getByTestId('safe-clean-hero-amount')).toHaveAttribute('aria-label', '1.5 GB');
    expect(screen.getByTestId('safe-clean-primary-btn')).toHaveTextContent('安全清理 1.5 GB');
    expect(screen.getByTestId('safe-bucket-checkbox-logs')).toHaveAttribute('aria-checked', 'false');

    rerender(
      <SafeCleanView
        {...makeProps({
          enabledCategories: new Set<ScanCategory>(),
          onToggleCategory,
        })}
      />
    );
    const primaryBtn = screen.getByTestId('safe-clean-primary-btn');
    expect(primaryBtn).toBeDisabled();
    expect(primaryBtn).toHaveTextContent('安全清理 0 B');
  });

  it('calls onInspectBucket when clicking View Items on a bucket card', () => {
    const onInspectBucket = vi.fn();
    render(<SafeCleanView {...makeProps({ onInspectBucket })} />);

    const cacheCard = screen.getByTestId('safe-bucket-card-cache');
    const inspectBtn = within(cacheCard).getByTestId('safe-bucket-inspect-cache');
    expect(inspectBtn).toHaveTextContent('明细');
    fireEvent.click(inspectBtn);
    expect(onInspectBucket).toHaveBeenCalledWith('cache');
  });

  it('renders Never Touched promise strip with real preservedSessionCount', () => {
    const { rerender } = render(
      <SafeCleanView {...makeProps({ reportSummary: makeReportSummary({ preservedSessionCount: 14 }) })} />
    );

    const promiseStrip = screen.getByTestId('safe-promise-strip');
    expect(promiseStrip).toHaveTextContent('不会清理');
    expect(promiseStrip).toHaveTextContent('聊天会话（保留 14 条）');
    expect(promiseStrip).toHaveTextContent('登录态、凭据、配置与主数据库');
    expect(promiseStrip).toHaveTextContent('已安装插件、扩展与本地模型');

    rerender(
      <SafeCleanView {...makeProps({ reportSummary: makeReportSummary({ preservedSessionCount: 0 }) })} />
    );
    expect(screen.getByTestId('safe-promise-strip')).toHaveTextContent('聊天会话');
    expect(screen.getByTestId('safe-promise-strip')).not.toHaveTextContent('保留');
  });

  it('renders review-suggested callout when totalReviewSuggestedCount > 0 and triggers onInspectReviewSuggested', () => {
    const onInspectReviewSuggested = vi.fn();
    const { rerender } = render(
      <SafeCleanView
        {...makeProps({
          reportSummary: makeReportSummary({
            totalReviewSuggestedCount: 5,
            reviewSuggestedSizeBytes: 500_000_000,
          }),
          onInspectReviewSuggested,
        })}
      />
    );

    const callout = screen.getByTestId('safe-review-callout');
    expect(callout).toHaveTextContent('按需清理');
    expect(callout).toHaveTextContent('500 MB');
    expect(callout).toHaveTextContent('5 项');

    const ctaBtn = screen.getByTestId('safe-review-callout-btn');
    expect(ctaBtn).toHaveTextContent('查看');
    fireEvent.click(ctaBtn);
    expect(onInspectReviewSuggested).toHaveBeenCalledTimes(1);

    rerender(
      <SafeCleanView
        {...makeProps({
          reportSummary: makeReportSummary({ totalReviewSuggestedCount: 0, reviewSuggestedSizeBytes: 0 }),
          onInspectReviewSuggested,
        })}
      />
    );
    expect(screen.queryByTestId('safe-review-callout')).not.toBeInTheDocument();
  });

  it('renders clean empty state with rescan and view-all-details actions when safeBuckets is empty', () => {
    const onRescan = vi.fn();
    const onSwitchToDetails = vi.fn();
    render(
      <SafeCleanView
        {...makeProps({
          reportSummary: makeReportSummary({
            safeBuckets: [],
            totalRecommendedCount: 0,
            recommendedSizeBytes: 0,
          }),
          enabledCategories: new Set<ScanCategory>(),
          onRescan,
          onSwitchToDetails,
        })}
      />
    );

    expect(screen.getByTestId('safe-clean-empty-hero')).toBeInTheDocument();
    expect(screen.getByText('已很干净')).toBeInTheDocument();
    expect(screen.getByText('暂无可清理的缓存、日志或临时文件')).toBeInTheDocument();
    expect(screen.queryByTestId('safe-clean-primary-btn')).not.toBeInTheDocument();

    const rescanBtn = screen.getByTestId('safe-clean-rescan-btn');
    expect(rescanBtn).toHaveTextContent('重新扫描');
    fireEvent.click(rescanBtn);
    expect(onRescan).toHaveBeenCalledTimes(1);

    const detailsBtn = screen.getByTestId('safe-clean-empty-details-btn');
    expect(detailsBtn).toHaveTextContent('查看明细');
    fireEvent.click(detailsBtn);
    expect(onSwitchToDetails).toHaveBeenCalledTimes(1);
  });

  it('orders buckets by SAFE_BUCKET_ORDER, hides zero-item buckets, and disables actions while busy', () => {
    render(
      <SafeCleanView
        {...makeProps({
          reportSummary: makeReportSummary({
            safeBuckets: [
              { category: 'temporary', itemCount: 2, totalBytes: 50_000, clientIds: ['cursor'] },
              { category: 'logs', itemCount: 0, totalBytes: 0, clientIds: [] },
              { category: 'cache', itemCount: 4, totalBytes: 100_000, clientIds: ['cursor'] },
            ],
          }),
          enabledCategories: new Set<ScanCategory>(['cache', 'temporary']),
          isCleaning: true,
        })}
      />
    );

    expect(screen.queryByTestId('safe-bucket-card-logs')).not.toBeInTheDocument();
    const cards = screen.getAllByTestId(/^safe-bucket-card-/);
    expect(cards.map((node) => node.getAttribute('data-testid'))).toEqual([
      'safe-bucket-card-cache',
      'safe-bucket-card-temporary',
    ]);
    expect(screen.getByTestId('safe-clean-primary-btn')).toBeDisabled();
    expect(screen.getByTestId('safe-bucket-checkbox-cache')).toBeDisabled();
  });

  it('renders in English with zero residual CJK characters', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;
    const { container, rerender } = render(
      <LocaleProvider initialPreference="en">
        <SafeCleanView
          {...makeProps({
            reportSummary: makeReportSummary({
              totalReviewSuggestedCount: 2,
              reviewSuggestedSizeBytes: 120_000_000,
            }),
          })}
        />
      </LocaleProvider>
    );

    expect(container.textContent).not.toMatch(CJK_RE);
    expect(screen.getByTestId('safe-clean-primary-btn')).toHaveTextContent('Safely Clean 1.7 GB');

    rerender(
      <LocaleProvider initialPreference="en">
        <SafeCleanView
          {...makeProps({
            reportSummary: makeReportSummary({ safeBuckets: [], preservedSessionCount: 0 }),
            enabledCategories: new Set<ScanCategory>(),
          })}
        />
      </LocaleProvider>
    );
    expect(container.textContent).not.toMatch(CJK_RE);
    expect(screen.getByText('Already Clean')).toBeInTheDocument();
  });

  it('renders unified 4-domain checkup grid, navigates to domains, retries errors, and has zero CJK in English', () => {
    const CJK_RE = /[\u4e00-\u9fff]/;
    const onOpenCheckupDomain = vi.fn();
    const onRetryCheckupDomain = vi.fn();
    const { container } = render(
      <LocaleProvider initialPreference="en">
        <SafeCleanView
          {...makeProps({
            reportSummary: makeReportSummary({
              worktreeCount: 3,
              worktreeSizeBytes: 300_000_000,
            }),
            devCacheSnapshot: {
              snapshotID: 'dc-1',
              scannedAt: '2026-12-13T00:00:00Z',
              items: [
                {
                  id: 'devcache:pip:cache',
                  toolID: 'pip',
                  toolName: 'pip',
                  ecosystem: 'python',
                  scope: 'globalCache',
                  cachePath: '/tmp/pip',
                  sizeBytes: 1_000_000_000,
                  sizeIsEstimate: false,
                  actionKind: 'trashDirectory',
                  status: 'ready',
                },
              ],
              totalBytes: 1_000_000_000,
              readyTrashBytes: 1_000_000_000,
              readyPruneTotalBytes: 0,
              configuredRepoRootCount: 1,
            },
            inventorySnapshot: null,
            inventoryError: 'timeout',
            onOpenCheckupDomain,
            onRetryCheckupDomain,
          })}
        />
      </LocaleProvider>
    );

    expect(container.textContent).not.toMatch(CJK_RE);
    expect(screen.getByTestId('checkup-domains-section')).toBeInTheDocument();
    // 1.7 GB (AI) + 1.0 GB (DevCache) + 0.3 GB (Worktrees) = 3 GB
    expect(screen.getByTestId('checkup-total-bill')).toHaveTextContent('4-domain reclaimable total: 3 GB');

    fireEvent.click(screen.getByTestId('checkup-domain-open-devCache'));
    expect(onOpenCheckupDomain).toHaveBeenCalledWith('devCache');

    fireEvent.click(screen.getByTestId('checkup-domain-open-worktrees'));
    expect(onOpenCheckupDomain).toHaveBeenCalledWith('worktrees');

    fireEvent.click(screen.getByTestId('checkup-domain-retry-inventory'));
    expect(onRetryCheckupDomain).toHaveBeenCalledWith('inventory');
  });
});
