import { render, screen } from '@testing-library/react';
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

describe('Sidebar AI 客户端 empty state (11.11)', () => {
  it('shows the pre-scan hint before the first scan and drops it once clients are listed', () => {
    const { rerender } = renderSidebar();
    expect(screen.getByText(HINT)).toHaveClass('sidebar-empty-hint');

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
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    expect(screen.getByTestId('nav-client-claude')).toBeInTheDocument();
  });

  it('hides the hint while the first scan is running, since the header already says 扫描中', () => {
    renderSidebar({ isScanning: true });
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    expect(screen.getByText('扫描中')).toBeInTheDocument();
  });

  it('renders the redesigned app icon in the sidebar header', () => {
    const { container } = renderSidebar();
    const img = container.querySelector('.brand-emblem img.brand-emblem-img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', '/app-icon.png');
    expect(img).toHaveAttribute('draggable', 'false');
  });

  it('places Project Space second, Skills & MCP third, Dev Caches fourth, and Client Plugins fifth below Space Overview', () => {
    const { container } = renderSidebar({
      inventoryIssueCount: 3,
      devCacheTotalBytes: 12_000_000,
      reportSummary: {
        ...summary,
        worktreeCount: 3,
        worktreeSizeBytes: 5 * 1024 * 1024,
        projectSpaceCount: 4,
        projectSpaceSizeBytes: 25_000_000,
      },
    });
    const navButtons = Array.from(container.querySelectorAll('nav.sidebar-scroll > button.sidebar-tile'));
    expect(navButtons[0]).toHaveAttribute('data-testid', 'nav-all-clients');
    expect(navButtons[1]).toHaveAttribute('data-testid', 'nav-project-space');
    expect(navButtons[1]).toHaveTextContent('项目空间');
    expect(screen.getByTestId('nav-project-space-meta')).toHaveTextContent('25 MB');
    expect(navButtons[2]).toHaveAttribute('data-testid', 'nav-inventory');
    expect(navButtons[2]).toHaveTextContent('Skills & MCP');
    expect(screen.getByTestId('nav-inventory-badge')).toHaveTextContent('3');
    expect(navButtons[3]).toHaveAttribute('data-testid', 'nav-dev-cache');
    expect(navButtons[3]).toHaveTextContent('开发工具缓存');
    expect(screen.getByTestId('nav-dev-cache-meta')).toHaveTextContent('12 MB');
    expect(navButtons[4]).toHaveAttribute('data-testid', 'nav-plugins');
    expect(navButtons[4]).toHaveTextContent('客户端插件');
    expect(navButtons[5]).toHaveAttribute('data-testid', 'nav-history');
    expect(navButtons[6]).toHaveAttribute('data-testid', 'nav-excluded');
    expect(screen.queryByRole('button', { name: /Worktrees/ })).not.toBeInTheDocument();
  });
});
