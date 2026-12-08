import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ClientSummaryDTO, ReportSummaryDTO } from '../rpc/types';
import { Sidebar } from './Sidebar';

const HINT = '扫描后将列出检测到的 AI 客户端';

const summary: ReportSummaryDTO = {
  scannedAt: '2024-10-01T00:00:00Z',
  totalBuiltInProfilesCount: 5,
  detectedBuiltInClientsCount: 1,
  skippedProtectedCount: 0,
  totalSizeBytes: 2048,
  recommendedSizeBytes: 1024,
  reviewSuggestedSizeBytes: 1024,
  protectedSizeBytes: 0,
  totalDiskFootprintBytes: 2048,
  totalItemCount: 2,
  totalRecommendedCount: 1,
  totalReviewSuggestedCount: 1,
  totalProtectedItemCount: 0,
};

const client: ClientSummaryDTO = {
  id: 'claude',
  name: 'Claude',
  symbolName: 'sparkles',
  accentToken: 'claude',
  kind: 'builtInClient',
  itemCount: 2,
  totalSizeBytes: 2048,
  recommendedSizeBytes: 1024,
  reviewSuggestedSizeBytes: 1024,
  protectedSizeBytes: 0,
};

function renderSidebar(overrides: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  const props: Parameters<typeof Sidebar>[0] = {
    selection: { kind: 'allClients' },
    onSelect: vi.fn(),
    isScanning: false,
    reportSummary: null,
    clients: [],
    historicalFreedBytes: 0,
    excludedCount: 0,
    diskCapacity: null,
    diskUnavailable: false,
    lastScanTime: '',
    platform: 'linux',
    effectiveTheme: 'light',
    ...overrides,
  };
  return render(<Sidebar {...props} />);
}

describe('Sidebar AI 客户端 visibility', () => {
  it('hides the AI clients section before scanning and shows it once scan completes', () => {
    const { rerender } = renderSidebar();
    expect(screen.queryByText('AI 客户端')).not.toBeInTheDocument();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();

    rerender(
      <Sidebar
        selection={{ kind: 'allClients' }}
        onSelect={vi.fn()}
        isScanning={false}
        reportSummary={summary}
        clients={[client]}
        historicalFreedBytes={0}
        excludedCount={0}
        diskCapacity={null}
        diskUnavailable={false}
        lastScanTime=""
        platform="linux"
        effectiveTheme="light"
      />
    );
    expect(screen.getByText('AI 客户端')).toBeInTheDocument();
    expect(screen.getByTestId('nav-client-claude')).toBeInTheDocument();
  });

  it('keeps the AI clients section hidden while a scan is running', () => {
    renderSidebar({ isScanning: true, reportSummary: summary, clients: [client] });
    expect(screen.queryByText('AI 客户端')).not.toBeInTheDocument();
    expect(screen.queryByTestId('nav-client-claude')).not.toBeInTheDocument();
  });

  it('renders the redesigned app icon in the sidebar header', () => {
    const { container } = renderSidebar();
    const img = container.querySelector('.brand-emblem img.brand-emblem-img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', '/app-icon.png');
    expect(img).toHaveAttribute('draggable', 'false');
  });

  it('keeps primary cleanup views + compact AI clients in scroll area and pins plugins/history/excluded to bottom utility dock', () => {
    const { container } = renderSidebar({
      inventoryIssueCount: 3,
      devCacheTotalBytes: 12_000_000,
      pluginCount: 2,
      excludedCount: 4,
      historicalFreedBytes: 5_000_000,
      reportSummary: {
        ...summary,
        worktreeCount: 3,
        worktreeSizeBytes: 5 * 1024 * 1024,
        projectSpaceCount: 4,
        projectSpaceSizeBytes: 25_000_000,
      },
      clients: [client],
    });
    const headers = Array.from(container.querySelectorAll('.sidebar-section-header')).map(
      (el) => el.querySelector('span')?.textContent?.trim() ?? '',
    );
    expect(headers).toEqual(['空间清理', 'AI 客户端']);

    const navButtons = Array.from(container.querySelectorAll('nav.sidebar-scroll > button.sidebar-tile'));
    expect(navButtons.map((btn) => btn.getAttribute('data-testid'))).toEqual([
      'nav-all-clients',
      'nav-project-space',
      'nav-dev-cache',
      'nav-inventory',
      'nav-client-claude',
    ]);
    expect(navButtons[1]).toHaveTextContent('项目空间');
    expect(screen.getByTestId('nav-project-space-meta')).toHaveTextContent('25 MB');
    expect(navButtons[2]).toHaveTextContent('开发工具缓存');
    expect(screen.getByTestId('nav-dev-cache-meta')).toHaveTextContent('12 MB');
    expect(navButtons[3]).toHaveTextContent('Skills & MCP');
    expect(screen.getByTestId('nav-inventory-badge')).toHaveTextContent('3');
    expect(navButtons[4]).toHaveClass('sidebar-tile-compact');

    const utilityDock = screen.getByTestId('sidebar-utility-dock');
    const utilityButtons = Array.from(utilityDock.querySelectorAll('button[data-testid]'));
    expect(utilityButtons.map((btn) => btn.getAttribute('data-testid'))).toEqual([
      'nav-plugins',
      'nav-history',
      'nav-excluded',
    ]);
    expect(within(utilityDock).getByTestId('nav-plugins')).toHaveTextContent('插件');
    expect(within(utilityDock).getByTestId('nav-history')).toHaveTextContent('记录');
    expect(within(utilityDock).getByTestId('nav-excluded')).toHaveTextContent('已排除');
    expect(screen.queryByRole('button', { name: /Worktrees/ })).not.toBeInTheDocument();
  });

  it('collapses detected AI clients beyond 6 and expands on toggle', () => {
    const manyClients: ClientSummaryDTO[] = Array.from({ length: 8 }, (_, idx) => ({
      ...client,
      id: `client-${idx + 1}`,
      name: `Client ${idx + 1}`,
    }));
    renderSidebar({
      reportSummary: { ...summary, detectedBuiltInClientsCount: 8 },
      clients: manyClients,
    });

    expect(screen.getByTestId('nav-client-client-6')).toBeInTheDocument();
    expect(screen.queryByTestId('nav-client-client-7')).not.toBeInTheDocument();
    const toggle = screen.getByTestId('sidebar-clients-toggle');
    expect(toggle).toHaveTextContent('展开其余 2 款');

    fireEvent.click(toggle);
    expect(screen.getByTestId('nav-client-client-7')).toBeInTheDocument();
    expect(screen.getByTestId('nav-client-client-8')).toBeInTheDocument();
    expect(toggle).toHaveTextContent('收起客户端列表');
  });

  it('renders a check-for-updates button in the utility dock when onCheckUpdates is provided', () => {
    const onCheckUpdates = vi.fn();
    renderSidebar({ onCheckUpdates });

    const btn = screen.getByTestId('nav-check-updates');
    expect(btn).toHaveTextContent('更新');
    fireEvent.click(btn);
    expect(onCheckUpdates).toHaveBeenCalledOnce();
  });

  it('displays the sum of safeBuckets on the overview tile when safeBuckets is present', () => {
    renderSidebar({
      reportSummary: {
        ...summary,
        totalSizeBytes: 50_000,
        recommendedSizeBytes: 10_000,
        safeBuckets: [
          { category: 'cache', itemCount: 2, totalBytes: 1_500, clientIds: ['claude'] },
          { category: 'logs', itemCount: 1, totalBytes: 500, clientIds: ['claude'] },
        ],
      },
      clients: [client],
    });

    expect(screen.getByTestId('nav-all-clients')).toHaveTextContent('2 KB');
  });
});
