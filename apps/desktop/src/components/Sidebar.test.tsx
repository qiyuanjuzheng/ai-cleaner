import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ClientSummaryDTO, ReportSummaryDTO } from '../rpc/types';
import { ReturnToScanButton } from './ReturnToScanButton';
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
    customDirs: [],
    onRemoveCustomDir: vi.fn(),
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
        customDirs={[]}
        onRemoveCustomDir={vi.fn()}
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
});

describe('Return_To_Scan_Control (11.16)', () => {
  it('keeps its label, accessible name, testid and click behaviour as a low-emphasis ghost button', () => {
    const onClick = vi.fn();
    render(<ReturnToScanButton onClick={onClick} />);
    const btn = screen.getByRole('button', { name: '返回扫描' });
    expect(btn).toHaveAttribute('data-testid', 'return-to-idle-btn');
    expect(btn).toHaveAttribute('title', '返回扫描并清空本次结果');
    expect(btn).toHaveClass('btn-ghost-text');
    expect(btn).not.toHaveClass('btn-subtle-pill');
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('is disabled while cleaning', () => {
    render(<ReturnToScanButton disabled onClick={vi.fn()} />);
    expect(screen.getByTestId('return-to-idle-btn')).toBeDisabled();
  });
});
