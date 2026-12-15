import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CoreClient, CoreRpcError, type CoreTransport } from '../rpc/client';
import type { CleanableItemDTO, RepoRootDTO } from '../rpc/types';
import { WorktreesView } from './WorktreesView';

function makeWorktree(overrides: Partial<CleanableItemDTO> = {}): CleanableItemDTO {
  return {
    id: 'wt-1',
    clientId: 'claude-code',
    clientName: 'Claude Code',
    ruleId: 'claude-code-repo-worktrees',
    displayName: 'ai-cleaner / feat-auth',
    preferredTitle: 'ai-cleaner / feat-auth',
    fileName: 'feat-auth',
    path: '/Users/demo/workspace/ai-cleaner/.claude/worktrees/feat-auth',
    category: 'sessions',
    recommendation: 'reviewSuggested',
    safetyNote: '仓库内 Git Worktree',
    safetyNoteMessage: { key: 'core.workspace.repoWorktree' },
    requiresIndividualSelection: true,
    bulkSelectable: false,
    selected: false,
    sourceBadge: '仓库内 Worktree',
    sourceBadgeKey: 'repoWorktree',
    sessionProjectName: 'ai-cleaner',
    isRecentlyModified: false,
    isSessionArtifact: false,
    isWorktree: true,
    isDirectory: true,
    isCustom: false,
    sizeBytes: 12_000_000,
    fileCount: 24,
    modifiedAt: '2026-12-01T10:00:00Z',
    ...overrides,
  };
}

function makeMockClient(items: CleanableItemDTO[]): CoreClient {
  const transport: CoreTransport = {
    async request<T>(method: string): Promise<T> {
      if (method === 'items.query') {
        return {
          reportRevision: 1,
          total: items.length,
          groups: [],
          items,
        } as T;
      }
      return {} as T;
    },
    onNotification: () => () => {},
    onMenuAction: () => () => {},
    revealScanItem: async () => {},
    revealWorkspacePath: async () => {},
    revealExcludedItem: async () => {},
    revealInventoryItem: async () => {},
    pickDirectory: async () => null,
    getHostPlatform: async () => 'macos',
  };
  return new CoreClient(transport);
}

describe('WorktreesView', () => {
  it('groups by client or repo, filters by status and client, and toggles individual selection', async () => {
    const cleanClaude = makeWorktree({
      id: 'wt-claude-clean',
      clientId: 'claude-code',
      clientName: 'Claude Code',
      fileName: 'feat-clean',
      sessionProjectName: 'alpha-repo',
      sizeBytes: 30_000_000,
      safetyNoteMessage: { key: 'core.workspace.repoWorktree' },
    });
    const dirtyCodex = makeWorktree({
      id: 'wt-codex-dirty',
      clientId: 'codex',
      clientName: 'Codex',
      fileName: 'task-dirty',
      sessionProjectName: 'beta-repo',
      sourceBadgeKey: undefined,
      sizeBytes: 10_000_000,
      safetyNoteMessage: { key: 'core.workspace.uncommittedChanges' },
    });

    const onToggleItem = vi.fn();
    const onRevealItem = vi.fn();

    render(
      <WorktreesView
        visible
        core={makeMockClient([cleanClaude, dirtyCodex])}
        scanId="scan-1"
        reportRevision={1}
        selectionRevision={0}
        isScanning={false}
        isCleaning={false}
        platform="macos"
        effectiveTheme="light"
        repoRoots={[]}
        repoRootStatuses={{}}
        onAddRepoRoot={vi.fn(async () => {})}
        onRemoveRepoRoot={vi.fn(async () => {})}
        onPickDirectory={vi.fn(async () => null)}
        onToggleItem={onToggleItem}
        onRevealItem={onRevealItem}
        onStartScan={vi.fn()}
        onScanNotFound={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('worktree-row-wt-claude-clean')).toBeInTheDocument();
      expect(screen.getByTestId('worktree-row-wt-codex-dirty')).toBeInTheDocument();
    });

    // Client breakdown chips filter rows
    fireEvent.click(screen.getByTestId('worktrees-client-chip-codex'));
    expect(screen.queryByTestId('worktree-row-wt-claude-clean')).not.toBeInTheDocument();
    expect(screen.getByTestId('worktree-row-wt-codex-dirty')).toBeInTheDocument();

    // Reset client filter and filter by clean vs attention
    fireEvent.click(screen.getByTestId('worktrees-client-all'));
    fireEvent.click(screen.getByTestId('worktrees-status-attention'));
    expect(screen.queryByTestId('worktree-row-wt-claude-clean')).not.toBeInTheDocument();
    expect(screen.getByTestId('worktree-row-wt-codex-dirty')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('worktrees-status-all'));
    fireEvent.click(screen.getByTestId('worktrees-group-repo'));
    expect(screen.getByTestId('worktrees-group-header-group:repo:alpha-repo')).toBeInTheDocument();
    expect(screen.getByTestId('worktrees-group-header-group:repo:beta-repo')).toBeInTheDocument();

    // Checkbox & reveal callbacks fire
    fireEvent.click(screen.getByTestId('worktree-check-wt-claude-clean'));
    expect(onToggleItem).toHaveBeenCalledWith(cleanClaude);
    fireEvent.click(screen.getByTestId('worktree-reveal-wt-codex-dirty'));
    expect(onRevealItem).toHaveBeenCalledWith(dirtyCodex);
  });

  it('manages extra scan folders in popover and surfaces localized rejection errors', async () => {
    const existingRoot: RepoRootDTO = {
      id: 'root-1',
      displayName: 'workspace',
      path: '/Users/demo/workspace',
      addedAt: '2026-12-01T00:00:00Z',
    };
    const onRemoveRepoRoot = vi.fn(async () => {});
    const onAddRepoRoot = vi.fn(async () => {
      throw new CoreRpcError({
        code: -32004,
        message: 'Safety blocked',
        data: {
          name: 'SAFETY_BLOCKED',
          reason: '云盘同步目录受保护',
          localizedMessage: {
            key: 'safety.repoRoot.cloudSyncProtected',
            params: { path: '/Users/demo/OneDrive/code' },
          },
        },
      });
    });

    render(
      <WorktreesView
        visible
        core={makeMockClient([])}
        scanId="scan-1"
        reportRevision={1}
        selectionRevision={0}
        isScanning={false}
        isCleaning={false}
        platform="macos"
        effectiveTheme="light"
        repoRoots={[existingRoot]}
        repoRootStatuses={{ 'root-1': true }}
        onAddRepoRoot={onAddRepoRoot}
        onRemoveRepoRoot={onRemoveRepoRoot}
        onPickDirectory={vi.fn(async () => '/Users/demo/OneDrive/code')}
        onToggleItem={vi.fn()}
        onRevealItem={vi.fn()}
        onStartScan={vi.fn()}
        onScanNotFound={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('worktrees-empty-none')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('worktrees-scan-folders-btn'));
    expect(screen.getByTestId('repo-root-root-1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('worktrees-add-folder-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('worktrees-folder-error')).toHaveTextContent('/Users/demo/OneDrive/code');
    });

    fireEvent.click(screen.getByTestId('remove-repo-root-root-1'));
    await waitFor(() => {
      expect(onRemoveRepoRoot).toHaveBeenCalledWith('root-1');
    });
  });
});
