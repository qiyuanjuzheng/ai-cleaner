import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CleanableItemDTO, TrashPreviewResponse } from '../rpc/types';
import { TrashConfirmationModal } from './TrashConfirmationModal';

function makeItem(overrides: Partial<CleanableItemDTO> = {}): CleanableItemDTO {
  return {
    id: 'item-1',
    clientId: 'cursor',
    clientName: 'Cursor',
    ruleId: 'cursor-cache',
    displayName: '应用缓存',
    preferredTitle: '应用缓存',
    fileName: 'Cache',
    path: '/Users/demo/Library/Application Support/Cursor/Cache',
    sizeBytes: 15_000_000,
    fileCount: 12,
    modifiedAt: '2026-12-01T10:00:00Z',
    category: 'cache',
    recommendation: 'recommended',
    safetyNote: 'Electron HTTP 缓存，移入废纸篓后下次启动会自动重建。',
    requiresIndividualSelection: false,
    isSessionArtifact: false,
    isDirectory: true,
    isCustom: false,
    isRecentlyModified: false,
    bulkSelectable: true,
    selected: true,
    ...overrides,
  };
}

function makePreview(items: CleanableItemDTO[]): TrashPreviewResponse {
  return {
    confirmationToken: 'tok-confirm-1',
    items,
    totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
    hasNotRecommended: items.some((item) => item.recommendation === 'notRecommended'),
  };
}

describe('TrashConfirmationModal dual-mode rendering', () => {
  it('renders calm summary mode with collapsed file paths when all preview items are recommended', () => {
    const onConfirm = vi.fn();
    const preview = makePreview([
      makeItem({
        id: 'safe-cursor-cache',
        clientId: 'cursor',
        clientName: 'Cursor',
        category: 'cache',
        path: '/Users/demo/Library/Application Support/Cursor/Cache',
        sizeBytes: 2_000_000,
      }),
      makeItem({
        id: 'safe-claude-logs',
        clientId: 'claude-code',
        clientName: 'Claude Code',
        category: 'logs',
        displayName: '调试日志',
        preferredTitle: '调试日志',
        path: '/Users/demo/.claude/logs/debug.log',
        isDirectory: false,
        sizeBytes: 500_000,
      }),
      makeItem({
        id: 'safe-codex-cache',
        clientId: 'codex',
        clientName: 'Codex',
        category: 'cache',
        path: '/Users/demo/.codex/cache',
        sizeBytes: 300_000,
      }),
      makeItem({
        id: 'safe-windsurf-logs',
        clientId: 'windsurf',
        clientName: 'Windsurf',
        category: 'logs',
        path: '/Users/demo/.windsurf/logs',
        sizeBytes: 100_000,
      }),
    ]);

    render(
      <TrashConfirmationModal
        preview={preview}
        platform="macos"
        isExecuting={false}
        staleError={null}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
        onRefreshPreview={vi.fn()}
      />
    );

    const modal = screen.getByTestId('trash-confirm-modal');
    expect(modal).toHaveTextContent('确认安全清理');
    expect(modal).toHaveTextContent('应用缓存');
    expect(modal).toHaveTextContent('运行日志');
    expect(modal).toHaveTextContent('涉及客户端：Cursor、Claude Code、Codex 等 1 款');
    expect(modal).toHaveTextContent('不含任何聊天会话、登录态、配置或插件');

    // Concrete file paths are collapsed and not rendered in DOM initially
    expect(screen.queryByText('~/Library/Application Support/Cursor/Cache')).not.toBeInTheDocument();
    expect(screen.queryByText('~/.claude/logs/debug.log')).not.toBeInTheDocument();
    expect(screen.queryByTestId('risk-ack-checkbox')).not.toBeInTheDocument();

    // Confirm button uses primary calm styling and is immediately enabled
    const confirmBtn = screen.getByTestId('confirm-trash-execute-btn');
    expect(confirmBtn).toHaveClass('btn-glow-primary');
    expect(confirmBtn).not.toHaveClass('btn-glow-danger');
    expect(confirmBtn).toBeEnabled();

    // Expanding details reveals grouped file paths
    const toggleBtn = screen.getByTestId('trash-modal-toggle-details');
    expect(toggleBtn).toHaveTextContent('查看全部 4 项文件路径');
    fireEvent.click(toggleBtn);
    expect(screen.getByText('~/Library/Application Support/Cursor/Cache')).toBeInTheDocument();
    expect(screen.getByText('~/.claude/logs/debug.log')).toBeInTheDocument();
    expect(toggleBtn).toHaveTextContent('收起文件路径');

    // Collapsing details hides paths again
    fireEvent.click(toggleBtn);
    expect(screen.queryByText('~/Library/Application Support/Cursor/Cache')).not.toBeInTheDocument();

    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  it('expands file paths immediately when preview includes reviewSuggested items', () => {
    const onConfirm = vi.fn();
    const preview = makePreview([
      makeItem({
        id: 'safe-item',
        path: '/Users/demo/Library/Application Support/Cursor/Cache',
      }),
      makeItem({
        id: 'review-item',
        clientId: 'claude-code',
        clientName: 'Claude Code',
        category: 'sessions',
        recommendation: 'reviewSuggested',
        displayName: '历史会话',
        preferredTitle: '历史会话',
        path: '/Users/demo/.claude/projects/demo/session.jsonl',
        isDirectory: false,
      }),
    ]);

    render(
      <TrashConfirmationModal
        preview={preview}
        platform="macos"
        isExecuting={false}
        staleError={null}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
        onRefreshPreview={vi.fn()}
      />
    );

    expect(screen.queryByText('确认安全清理')).not.toBeInTheDocument();
    expect(screen.queryByTestId('trash-modal-toggle-details')).not.toBeInTheDocument();
    expect(screen.getByText('~/Library/Application Support/Cursor/Cache')).toBeInTheDocument();
    expect(screen.getByText('~/.claude/projects/demo/session.jsonl')).toBeInTheDocument();
    expect(screen.queryByTestId('risk-ack-checkbox')).not.toBeInTheDocument();

    const confirmBtn = screen.getByTestId('confirm-trash-execute-btn');
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  it('keeps red risk warning, mandatory acknowledgement checkbox, and btn-glow-danger when hasNotRecommended is true', () => {
    const onConfirm = vi.fn();
    const preview = makePreview([
      makeItem({
        id: 'risk-item',
        category: 'protectedData',
        recommendation: 'notRecommended',
        displayName: '主数据库',
        preferredTitle: '主数据库',
        path: '/Users/demo/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
        safetyNote: '包含登录状态与核心配置',
      }),
    ]);

    render(
      <TrashConfirmationModal
        preview={preview}
        platform="macos"
        isExecuting={false}
        staleError={null}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
        onRefreshPreview={vi.fn()}
      />
    );

    const modal = screen.getByTestId('trash-confirm-modal');
    expect(modal).toHaveTextContent('确认移入废纸篓（含高风险项）');
    expect(modal).toHaveTextContent('包含 1 项「不建议清理」条目');
    expect(screen.getByText('~/Library/Application Support/Cursor/User/globalStorage/state.vscdb')).toBeInTheDocument();

    const confirmBtn = screen.getByTestId('confirm-trash-execute-btn');
    expect(confirmBtn).toHaveClass('btn-glow-danger');
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(screen.getByTestId('risk-ack-checkbox'));
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('resets showDetails and acknowledgedRisk when preview.confirmationToken changes', () => {
    const safePreviewA: TrashPreviewResponse = {
      ...makePreview([
        makeItem({
          id: 'safe-item-a',
          path: '/Users/demo/Library/Application Support/Cursor/Cache',
        }),
      ]),
      confirmationToken: 'tok-safe-1',
    };
    const safePreviewB: TrashPreviewResponse = {
      ...makePreview([
        makeItem({
          id: 'safe-item-b',
          path: '/Users/demo/Library/Application Support/Cursor/Logs',
        }),
      ]),
      confirmationToken: 'tok-safe-2',
    };
    const riskPreviewA: TrashPreviewResponse = {
      ...makePreview([
        makeItem({
          id: 'risk-item-a',
          category: 'protectedData',
          recommendation: 'notRecommended',
          path: '/Users/demo/.cursor/state.vscdb',
        }),
      ]),
      confirmationToken: 'tok-risk-1',
    };
    const riskPreviewB: TrashPreviewResponse = {
      ...makePreview([
        makeItem({
          id: 'risk-item-b',
          category: 'protectedData',
          recommendation: 'notRecommended',
          path: '/Users/demo/.cursor/state-2.vscdb',
        }),
      ]),
      confirmationToken: 'tok-risk-2',
    };

    const { rerender } = render(
      <TrashConfirmationModal
        preview={safePreviewA}
        platform="macos"
        isExecuting={false}
        staleError={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
      />
    );

    // Expand file details on tok-safe-1
    fireEvent.click(screen.getByTestId('trash-modal-toggle-details'));
    expect(screen.getByText('~/Library/Application Support/Cursor/Cache')).toBeInTheDocument();

    // Switching to tok-safe-2 collapses file details again
    rerender(
      <TrashConfirmationModal
        preview={safePreviewB}
        platform="macos"
        isExecuting={false}
        staleError={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
      />
    );
    expect(screen.queryByText('~/Library/Application Support/Cursor/Logs')).not.toBeInTheDocument();
    expect(screen.getByTestId('trash-modal-toggle-details')).toHaveAttribute('aria-expanded', 'false');

    // Switch to risk preview, acknowledge risk, then refresh token -> must reset acknowledgedRisk
    rerender(
      <TrashConfirmationModal
        preview={riskPreviewA}
        platform="macos"
        isExecuting={false}
        staleError={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
      />
    );
    const confirmBtn = screen.getByTestId('confirm-trash-execute-btn');
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(screen.getByTestId('risk-ack-checkbox'));
    expect(confirmBtn).toBeEnabled();

    rerender(
      <TrashConfirmationModal
        preview={riskPreviewB}
        platform="macos"
        isExecuting={false}
        staleError={null}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
      />
    );
    expect(screen.getByTestId('confirm-trash-execute-btn')).toBeDisabled();
  });
});
