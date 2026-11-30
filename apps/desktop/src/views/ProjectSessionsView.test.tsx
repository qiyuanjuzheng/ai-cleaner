import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DURATION, REDUCED_MOTION_FADE_MS } from '../lib/motion';
import { PRESENCE_FALLBACK_SLACK_MS } from '../components/Presence';
import type { CoreClient } from '../rpc/client';
import type { CleanableItemDTO, ClientSummaryDTO, ProjectSummaryDTO } from '../rpc/types';
import { ProjectSessionsView } from './ProjectSessionsView';

function setReducedMotion(reduced: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: reduced && query.includes('prefers-reduced-motion'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList
  );
}

const CLIENT: ClientSummaryDTO = {
  id: 'codex',
  name: 'Codex',
  symbolName: 'cpu',
  accentToken: 'codex',
  kind: 'builtInClient',
  itemCount: 2,
  totalSizeBytes: 8192,
  recommendedSizeBytes: 0,
  reviewSuggestedSizeBytes: 8192,
  protectedSizeBytes: 0,
};

const PROJECTS: ProjectSummaryDTO[] = [
  {
    projectId: 'proj-1',
    name: 'ai-cleaner',
    workspacePath: '/Users/test/ai-cleaner',
    sessionCount: 2,
    sizeBytes: 8192,
    isProtected: false,
  },
];

const SESSIONS: CleanableItemDTO[] = [
  {
    id: 'sess-1',
    clientId: 'codex',
    clientName: 'Codex',
    ruleId: 'codex-sessions',
    displayName: '会话记录',
    preferredTitle: 'First session',
    fileName: 'sess-1.jsonl',
    path: '/Users/test/.codex/sessions/sess-1.jsonl',
    category: 'sessions',
    recommendation: 'reviewSuggested',
    safetyNote: '旧会话记录，建议按需清理。',
    requiresIndividualSelection: false,
    bulkSelectable: true,
    selected: false,
    isRecentlyModified: false,
    isSessionArtifact: false,
    isDirectory: false,
    isCustom: false,
    sizeBytes: 4096,
    fileCount: 1,
    modifiedAt: '2026-11-20T11:00:00Z',
  },
  {
    id: 'sess-2',
    clientId: 'codex',
    clientName: 'Codex',
    ruleId: 'codex-sessions',
    displayName: '会话记录',
    preferredTitle: 'Second session',
    fileName: 'sess-2.jsonl',
    path: '/Users/test/.codex/sessions/sess-2.jsonl',
    category: 'sessions',
    recommendation: 'reviewSuggested',
    safetyNote: '第二条会话记录。',
    requiresIndividualSelection: false,
    bulkSelectable: true,
    selected: false,
    isRecentlyModified: false,
    isSessionArtifact: false,
    isDirectory: false,
    isCustom: false,
    sizeBytes: 4096,
    fileCount: 1,
    modifiedAt: '2026-11-21T11:00:00Z',
  },
];

function createStubCore(): CoreClient {
  return {
    listProjects: vi.fn(async () => ({ projects: PROJECTS })),
    queryProjectSessions: vi.fn(async () => ({
      reportRevision: 1,
      total: SESSIONS.length,
      groups: [],
      items: SESSIONS,
    })),
  } as unknown as CoreClient;
}

const noop = () => {};
const asyncNoop = async () => {};

function renderView() {
  return render(
    <ProjectSessionsView
      core={createStubCore()}
      scanId="scan-1"
      client={CLIENT}
      reportRevision={1}
      selectionRevision={1}
      isBusy={false}
      platform="macos"
      onBackToClient={noop}
      onToggleSessionItem={asyncNoop}
      onSelectAllSessions={asyncNoop}
      onToggleProtection={asyncNoop}
      onInspectFullTitle={noop}
      onRevealItem={noop}
      onScanNotFound={noop}
      onStartScan={noop}
    />
  );
}

describe('ProjectSessionsView session detail panel motion (AICL-43)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('mounts the detail panel with data-state="open" on expand and unmounts on animationend after collapse', async () => {
    setReducedMotion(false);
    renderView();

    const expandButtons = await screen.findAllByTestId('session-expand-btn');
    expect(screen.queryByTestId('session-detail-panel')).toBeNull();
    expect(expandButtons[0]).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(expandButtons[0]);
    const panel = screen.getByTestId('session-detail-panel');
    expect(panel).toHaveClass('session-detail-panel');
    expect(panel).toHaveAttribute('data-state', 'open');
    expect(expandButtons[0]).toHaveAttribute('aria-expanded', 'true');

    // 收起：先翻转到 closed 并留在 DOM 里播放退场动画
    fireEvent.click(expandButtons[0]);
    expect(expandButtons[0]).toHaveAttribute('aria-expanded', 'false');
    expect(panel).toHaveAttribute('data-state', 'closed');
    expect(screen.getByTestId('session-detail-panel')).toBe(panel);

    // 后代冒泡上来的 animationend 不会提前卸载
    fireEvent.animationEnd(panel.firstElementChild!);
    expect(screen.getByTestId('session-detail-panel')).toBe(panel);

    // 面板自身的 animationend 触发卸载
    fireEvent.animationEnd(panel);
    expect(screen.queryByTestId('session-detail-panel')).toBeNull();
  });

  it('unmounts the closing detail panel after the exit fallback timeout and cancels unmount when reopened mid-exit', async () => {
    setReducedMotion(false);
    renderView();

    const expandButtons = await screen.findAllByTestId('session-expand-btn');
    vi.useFakeTimers();

    fireEvent.click(expandButtons[0]);
    const panel = screen.getByTestId('session-detail-panel');
    expect(panel).toHaveAttribute('data-state', 'open');

    // 收起后中途再次展开，立即翻回 open 并取消卸载
    fireEvent.click(expandButtons[0]);
    expect(panel).toHaveAttribute('data-state', 'closed');
    act(() => vi.advanceTimersByTime(DURATION.exit / 2));
    fireEvent.click(expandButtons[0]);
    expect(screen.getByTestId('session-detail-panel')).toBe(panel);
    expect(panel).toHaveAttribute('data-state', 'open');
    act(() => vi.advanceTimersByTime(DURATION.exit + PRESENCE_FALLBACK_SLACK_MS));
    expect(screen.getByTestId('session-detail-panel')).toBe(panel);

    // 再次收起，不发 animationend，靠兜底超时卸载
    fireEvent.click(expandButtons[0]);
    expect(panel).toHaveAttribute('data-state', 'closed');
    act(() => vi.advanceTimersByTime(DURATION.exit + PRESENCE_FALLBACK_SLACK_MS - 1));
    expect(screen.getByTestId('session-detail-panel')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('session-detail-panel')).toBeNull();
  });

  it('shortens the detail panel exit fallback timeout under reduced motion', async () => {
    setReducedMotion(true);
    renderView();

    const expandButtons = await screen.findAllByTestId('session-expand-btn');
    await waitFor(() => expect(expandButtons).toHaveLength(2));
    vi.useFakeTimers();

    fireEvent.click(expandButtons[0]);
    expect(screen.getByTestId('session-detail-panel')).toHaveAttribute('data-state', 'open');

    fireEvent.click(expandButtons[0]);
    expect(screen.getByTestId('session-detail-panel')).toHaveAttribute('data-state', 'closed');

    act(() => vi.advanceTimersByTime(REDUCED_MOTION_FADE_MS + PRESENCE_FALLBACK_SLACK_MS - 1));
    expect(screen.getByTestId('session-detail-panel')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('session-detail-panel')).toBeNull();
  });
});
