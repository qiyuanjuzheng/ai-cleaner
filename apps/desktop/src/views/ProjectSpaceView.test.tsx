import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CoreClient } from '../rpc/client';
import type { CleanableItemDTO, ProjectSpaceSummaryDTO } from '../rpc/types';
import { ProjectSpaceView } from './ProjectSpaceView';

const PROJECTS: ProjectSpaceSummaryDTO[] = [
  {
    projectId: 'git:alpha',
    name: 'alpha-repo',
    workspacePath: '/Users/dev/alpha-repo',
    identifiedBytes: 12_000_000,
    recommendedBytes: 8_000_000,
    protection: 'none',
    isProjectProtected: false,
    spaceKind: 'gitRepo',
    clientIds: ['claude-code', 'cursor'],
    itemCount: 2,
    sessionCount: 2,
    taskWorkspaceCount: 0,
    worktreeCount: 0,
  },
  {
    projectId: 'git:beta',
    name: 'beta-repo',
    workspacePath: '/Users/dev/beta-repo',
    identifiedBytes: 5_000_000,
    recommendedBytes: 5_000_000,
    protection: 'none',
    isProjectProtected: false,
    spaceKind: 'gitRepo',
    clientIds: ['cursor'],
    itemCount: 1,
    sessionCount: 1,
    taskWorkspaceCount: 0,
    worktreeCount: 0,
  },
];

const ALPHA_ITEMS: CleanableItemDTO[] = [
  {
    id: 'item-claude',
    clientId: 'claude-code',
    clientName: 'Claude Code',
    ruleId: 'claude-sessions',
    displayName: 'Claude Session A',
    preferredTitle: 'Claude Session A',
    fileName: 'session-a.jsonl',
    category: 'sessions',
    recommendation: 'recommended',
    safetyNote: '',
    requiresIndividualSelection: false,
    bulkSelectable: true,
    selected: false,
    isRecentlyModified: false,
    isSessionArtifact: false,
    isDirectory: false,
    isCustom: false,
    sizeBytes: 7_000_000,
    fileCount: 1,
    modifiedAt: '2026-11-01T00:00:00Z',
    path: '/Users/dev/.claude/projects/alpha/session-a.jsonl',
    projectSpaceKind: 'session',
  },
  {
    id: 'item-cursor',
    clientId: 'cursor',
    clientName: 'Cursor',
    ruleId: 'cursor-sessions',
    displayName: 'Cursor Session B',
    preferredTitle: 'Cursor Session B',
    fileName: 'session-b.json',
    category: 'sessions',
    recommendation: 'recommended',
    safetyNote: '',
    requiresIndividualSelection: false,
    bulkSelectable: true,
    selected: false,
    isRecentlyModified: false,
    isSessionArtifact: false,
    isDirectory: false,
    isCustom: false,
    sizeBytes: 5_000_000,
    fileCount: 1,
    modifiedAt: '2026-11-01T00:00:00Z',
    path: '/Users/dev/.cursor/projects/alpha/session-b.json',
    projectSpaceKind: 'session',
  },
];

function createStubCore(): CoreClient {
  return {
    listProjectSpaces: vi.fn().mockResolvedValue({ projects: PROJECTS }),
    queryItems: vi.fn().mockResolvedValue({ items: ALPHA_ITEMS, total: ALPHA_ITEMS.length, groups: [] }),
  } as unknown as CoreClient;
}

describe('ProjectSpaceView client filter', () => {
  it('pre-filters projects and detail items by initialClientId and clears via the client chip', async () => {
    const core = createStubCore();
    const onClientFilterChange = vi.fn();

    const { container } = render(
      <ProjectSpaceView
        visible
        core={core}
        scanId="scan-1"
        reportRevision={1}
        selectionRevision={1}
        isScanning={false}
        isCleaning={false}
        platform="macos"
        initialClientId="claude-code"
        clientDisplayNames={{ 'claude-code': 'Claude Code', cursor: 'Cursor' }}
        onClientFilterChange={onClientFilterChange}
        onOpenAllWorktrees={vi.fn()}
        onStartScan={vi.fn()}
        onToggleItem={vi.fn().mockResolvedValue(undefined)}
        onToggleProtection={vi.fn().mockResolvedValue(undefined)}
        onInspectFullTitle={vi.fn()}
        onRevealItem={vi.fn()}
        onScanNotFound={vi.fn()}
      />,
    );

    await waitFor(() => expect(container.querySelector('.project-space-ranked-list')).not.toBeNull());
    const rankedList = container.querySelector('.project-space-ranked-list') as HTMLElement;
    expect(within(rankedList).getByText('alpha-repo')).toBeInTheDocument();
    expect(within(rankedList).queryByText('beta-repo')).not.toBeInTheDocument();

    const trigger = screen.getByTestId('project-space-client-select');
    expect(trigger).toHaveTextContent('Claude Code');
    const clearBtn = screen.getByTestId('project-space-client-filter-chip');

    fireEvent.click(within(rankedList).getByText('alpha-repo'));
    await waitFor(() => expect(screen.getByText('Claude Session A')).toBeInTheDocument());
    expect(screen.queryByText('Cursor Session B')).not.toBeInTheDocument();

    fireEvent.click(clearBtn);
    expect(onClientFilterChange).toHaveBeenCalledWith('');
    await waitFor(() => expect(within(rankedList).getByText('beta-repo')).toBeInTheDocument());
    expect(screen.getByText('Cursor Session B')).toBeInTheDocument();
  });

  it('filters projects interactively via the custom client popover menu', async () => {
    const core = createStubCore();

    const { container } = render(
      <ProjectSpaceView
        visible
        core={core}
        scanId="scan-1"
        reportRevision={1}
        selectionRevision={1}
        isScanning={false}
        isCleaning={false}
        platform="macos"
        clientDisplayNames={{ 'claude-code': 'Claude Code', cursor: 'Cursor' }}
        onOpenAllWorktrees={vi.fn()}
        onStartScan={vi.fn()}
        onToggleItem={vi.fn().mockResolvedValue(undefined)}
        onToggleProtection={vi.fn().mockResolvedValue(undefined)}
        onInspectFullTitle={vi.fn()}
        onRevealItem={vi.fn()}
        onScanNotFound={vi.fn()}
      />,
    );

    await waitFor(() => expect(container.querySelector('.project-space-ranked-list')).not.toBeNull());
    const rankedList = container.querySelector('.project-space-ranked-list') as HTMLElement;
    expect(within(rankedList).getByText('beta-repo')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('project-space-client-select'));
    fireEvent.click(screen.getByTestId('project-space-client-option-claude-code'));

    expect(within(rankedList).getByText('alpha-repo')).toBeInTheDocument();
    expect(within(rankedList).queryByText('beta-repo')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-space-client-select')).toHaveTextContent('Claude Code');
  });
});
