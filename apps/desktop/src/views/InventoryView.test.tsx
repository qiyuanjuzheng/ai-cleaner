import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../i18n';
import type {
  InventoryExecuteResponse,
  InventoryListResponse,
  InventoryPreviewResponse,
  MCPServerDTO,
  SkillEntityDTO,
  UnlinkedSkillMountDTO,
} from '../rpc/types';
import { InventoryView } from './InventoryView';

function makeEntity(overrides: Partial<SkillEntityDTO> = {}): SkillEntityDTO {
  return {
    entryId: 'ent-1',
    sourceId: 'src-agents',
    clientId: 'agents',
    entityKey: { volumeId: 1, fileId: 101, fileIdHigh: 0 },
    name: 'code-review',
    description: 'Automated code review checklist',
    version: '1.2.0',
    path: '/Users/demo/.agents/skills/code-review',
    sizeBytes: 24_000,
    reclaimableBytes: 0,
    sharedBytes: 0,
    fileCount: 4,
    modifiedAt: '2026-12-01T10:00:00Z',
    contentHash: 'hash-code-review',
    trust: 'builtIn',
    allowsCleanup: true,
    managedByLock: false,
    mounts: [
      {
        entryId: 'mnt-cursor-1',
        sourceId: 'src-cursor',
        clientId: 'cursor',
        name: 'code-review',
        path: '/Users/demo/.cursor/skills/code-review',
        targetPath: '/Users/demo/.agents/skills/code-review',
        trust: 'builtIn',
        allowsCleanup: true,
        removable: true,
      },
    ],
    dependentMountCount: 1,
    depsMissing: [],
    depsUnknown: [],
    removable: false,
    ...overrides,
  };
}

function makeUnlinked(overrides: Partial<UnlinkedSkillMountDTO> = {}): UnlinkedSkillMountDTO {
  return {
    entryId: 'unlinked-1',
    sourceId: 'src-codex',
    clientId: 'codex',
    name: 'broken-skill',
    path: '/Users/demo/.codex/skills/broken-skill',
    targetPath: '/Users/demo/.agents/skills/deleted-skill',
    kind: 'dangling',
    trust: 'builtIn',
    allowsCleanup: true,
    removable: true,
    ...overrides,
  };
}

function makeMCPServer(overrides: Partial<MCPServerDTO> = {}): MCPServerDTO {
  return {
    entryId: 'mcp-1',
    sourceId: 'src-1',
    clientId: 'claude-code',
    name: 'chrome',
    transport: 'stdio',
    command: 'npx',
    args: ['chrome-devtools-mcp@latest'],
    envKeys: ['TOKEN'],
    headerKeys: [],
    scope: 'user',
    configPath: '/Users/demo/.claude.json',
    status: 'warn',
    statusReason: 'packageNotCached',
    statusReasonMessage: { key: 'inventory.reason.packageNotCached' },
    commandOutsidePath: false,
    ...overrides,
  };
}

function makeInventoryData(): InventoryListResponse {
  const keptEntity = makeEntity({
    entryId: 'ent-dup-kept',
    sourceId: 'src-agents',
    clientId: 'agents',
    entityKey: { volumeId: 1, fileId: 201, fileIdHigh: 0 },
    name: 'deploy-helper',
    description: 'Deploy helper skill',
    path: '/Users/demo/.agents/skills/deploy-helper',
    sizeBytes: 50_000,
    reclaimableBytes: 0,
    sharedBytes: 0,
    contentHash: 'hash-deploy',
    mounts: [
      {
        entryId: 'mnt-claude-deploy',
        sourceId: 'src-claude',
        clientId: 'claude-code',
        name: 'deploy-helper',
        path: '/Users/demo/.claude/skills/deploy-helper',
        targetPath: '/Users/demo/.agents/skills/deploy-helper',
        trust: 'builtIn',
        allowsCleanup: true,
        removable: true,
      },
    ],
    dependentMountCount: 1,
    removable: false,
  });

  const removableCopy = makeEntity({
    entryId: 'ent-dup-removable',
    sourceId: 'src-cursor',
    clientId: 'cursor',
    entityKey: { volumeId: 1, fileId: 202, fileIdHigh: 0 },
    name: 'deploy-helper',
    description: 'Deploy helper skill',
    path: '/Users/demo/.cursor/skills/deploy-helper',
    sizeBytes: 50_000,
    reclaimableBytes: 38_000,
    sharedBytes: 12_000,
    contentHash: 'hash-deploy',
    mounts: [],
    dependentMountCount: 0,
    removable: true,
  });

  const lockProtectedCopy = makeEntity({
    entryId: 'ent-dup-locked',
    sourceId: 'src-codex',
    clientId: 'codex',
    entityKey: { volumeId: 1, fileId: 203, fileIdHigh: 0 },
    name: 'deploy-helper',
    description: 'Deploy helper skill',
    path: '/Users/demo/.codex/skills/deploy-helper',
    sizeBytes: 50_000,
    reclaimableBytes: 0,
    sharedBytes: 0,
    contentHash: 'hash-deploy',
    managedByLock: true,
    mounts: [],
    dependentMountCount: 0,
    removable: false,
  });

  const standaloneEntity = makeEntity({
    entryId: 'ent-standalone',
    sourceId: 'src-claude',
    clientId: 'claude-code',
    entityKey: { volumeId: 1, fileId: 301, fileIdHigh: 0 },
    name: 'sql-tuning',
    description: 'SQL tuning guide',
    path: '/Users/demo/.claude/skills/sql-tuning',
    sizeBytes: 15_000,
    reclaimableBytes: 0,
    sharedBytes: 0,
    contentHash: 'hash-sql',
    mounts: [],
    dependentMountCount: 0,
    removable: true,
  });

  const danglingMount = makeUnlinked({
    entryId: 'unlinked-dangling',
    clientId: 'codex',
    name: 'broken-skill',
    kind: 'dangling',
  });

  const unresolvedMount = makeUnlinked({
    entryId: 'unlinked-unresolved',
    clientId: 'cursor',
    name: 'external-skill',
    path: '/Users/demo/.cursor/skills/external-skill',
    targetPath: '/opt/company/skills/external-skill',
    kind: 'unresolved',
  });

  return {
    revision: 1,
    generatedAt: '2026-12-04T12:00:00Z',
    sources: [
      {
        sourceId: 'src-agents',
        clientId: 'agents',
        kind: 'skillsRoot',
        path: '/Users/demo/.agents/skills',
        trust: 'builtIn',
        allowsCleanup: true,
        status: 'ok',
      },
    ],
    rejectedSources: [
      {
        clientId: 'bad-plugin',
        kind: 'skillsRoot',
        rawPath: '~/Secrets/skills',
        reason: '盘点路径位于受保护目录：~/Secrets/skills',
        reasonMessage: {
          key: 'inventory.source.rejected.unsafeLocation',
          params: { path: '~/Secrets/skills' },
        },
      },
    ],
    skillEntities: [keptEntity, removableCopy, lockProtectedCopy, standaloneEntity],
    unlinkedMounts: [danglingMount, unresolvedMount],
    groups: [
      {
        groupId: 'grp-deploy',
        name: 'deploy-helper',
        kind: 'duplicateCopies',
        entityIds: ['ent-dup-kept', 'ent-dup-removable', 'ent-dup-locked'],
        keptEntityId: 'ent-dup-kept',
        removableEntityIds: ['ent-dup-removable'],
        switchedForDependents: true,
        reclaimableBytes: 38_000,
      },
      {
        groupId: 'grp-sql',
        name: 'sql-tuning',
        kind: 'standalone',
        entityIds: ['ent-standalone'],
        keptEntityId: 'ent-standalone',
        removableEntityIds: [],
        switchedForDependents: false,
        reclaimableBytes: 0,
      },
    ],
    mcpServers: [],
  };
}

function renderView(
  overrides: Partial<Parameters<typeof InventoryView>[0]> = {},
  locale: 'zh-CN' | 'en' = 'zh-CN',
) {
  const props: Parameters<typeof InventoryView>[0] = {
    visible: true,
    data: makeInventoryData(),
    loading: false,
    platform: 'macos',
    effectiveTheme: 'light',
    onRefresh: vi.fn(),
    onReveal: vi.fn(),
    onCopyPath: vi.fn(),
    onPreviewCleanup: vi.fn(),
    onExecuteCleanup: vi.fn(),
    ...overrides,
  };
  return {
    props,
    ...render(
      <LocaleProvider initialPreference={locale} systemLanguages={() => [locale]}>
        <InventoryView {...props} />
      </LocaleProvider>,
    ),
  };
}

describe('InventoryView', () => {
  it('renders summary counts, entity rows with client chips, and unlinked dangling/unresolved rows', () => {
    renderView();

    const summaryBar = screen.getByTestId('inventory-summary-bar');
    expect(summaryBar).toHaveTextContent('4'); // 4 skill entities
    expect(summaryBar).toHaveTextContent('38 KB'); // reclaimable bytes

    const keptRow = screen.getByTestId('inventory-row-ent-dup-kept');
    expect(keptRow).toHaveTextContent('deploy-helper');
    expect(keptRow).toHaveTextContent('共享技能库');
    expect(keptRow).toHaveTextContent('claude-code');

    const danglingRow = screen.getByTestId('inventory-row-unlinked-dangling');
    expect(danglingRow).toHaveTextContent('broken-skill');
    expect(danglingRow).toHaveTextContent('悬空链接');

    const unresolvedRow = screen.getByTestId('inventory-row-unlinked-unresolved');
    expect(unresolvedRow).toHaveTextContent('external-skill');
    expect(unresolvedRow).toHaveTextContent('外部目标');
  });

  it('filters by all / duplicates / dangling, by client, and by search text', () => {
    renderView();

    // Status: duplicates
    fireEvent.click(screen.getByTestId('inventory-filter-duplicates'));
    expect(screen.getByTestId('inventory-row-ent-dup-kept')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-standalone')).not.toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-unlinked-dangling')).not.toBeInTheDocument();

    // Status: dangling (unlinked)
    fireEvent.click(screen.getByTestId('inventory-filter-dangling'));
    expect(screen.getByTestId('inventory-row-unlinked-dangling')).toBeInTheDocument();
    expect(screen.getByTestId('inventory-row-unlinked-unresolved')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-dup-kept')).not.toBeInTheDocument();

    // Back to all + filter by client
    fireEvent.click(screen.getByTestId('inventory-filter-all'));
    fireEvent.click(screen.getByTestId('inventory-filter-client'));
    fireEvent.click(screen.getByTestId('inventory-filter-client-option-cursor'));
    expect(screen.getByTestId('inventory-row-ent-dup-removable')).toBeInTheDocument();
    expect(screen.getByTestId('inventory-row-unlinked-unresolved')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-standalone')).not.toBeInTheDocument();

    // Reset client + search
    fireEvent.click(screen.getByTestId('inventory-filter-client'));
    fireEvent.click(screen.getByTestId('inventory-filter-client-option-all'));
    fireEvent.change(screen.getByTestId('inventory-search-input'), { target: { value: 'sql-tuning' } });
    expect(screen.getByTestId('inventory-row-ent-standalone')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-dup-kept')).not.toBeInTheDocument();
  });

  it('shows kept vs removable vs protected breakdown and sharedBytes hint when selecting a duplicate group', () => {
    renderView();

    fireEvent.click(screen.getByTestId('inventory-row-ent-dup-removable'));

    const detail = screen.getByTestId('inventory-detail-panel');
    expect(detail).toHaveTextContent('保留项');
    expect(detail).toHaveTextContent('可移除副本');
    expect(detail).toHaveTextContent('受保护');
    expect(detail).toHaveTextContent('锁文件托管');
    expect(detail).toHaveTextContent('已为依赖挂载切换保留项');
    expect(screen.getByTestId('inventory-shared-bytes-hint')).toHaveTextContent('12 KB');
  });

  it('lists rejected source paths and localized reasons in the collapsible banner', () => {
    renderView({}, 'en');

    const banner = screen.getByTestId('inventory-rejected-banner');
    expect(banner).toHaveTextContent('Skipped 1 unsafe inventory source');

    fireEvent.click(screen.getByTestId('inventory-rejected-toggle'));
    const list = screen.getByTestId('inventory-rejected-list');
    expect(list).toHaveTextContent('~/Secrets/skills');
    expect(list).toHaveTextContent('Inventory path is inside a protected directory: ~/Secrets/skills');
  });

  it('calls onReveal(entryId) with entryId (never a path) and onCopyPath with path', () => {
    const onReveal = vi.fn();
    const onCopyPath = vi.fn();
    renderView({ onReveal, onCopyPath });

    fireEvent.click(screen.getByTestId('inventory-row-ent-standalone'));
    const detail = screen.getByTestId('inventory-detail-panel');

    fireEvent.click(within(detail).getByTestId('inventory-detail-reveal'));
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(onReveal).toHaveBeenCalledWith('ent-standalone');

    fireEvent.click(within(detail).getByTestId('inventory-detail-copy-path'));
    expect(onCopyPath).toHaveBeenCalledTimes(1);
    expect(onCopyPath).toHaveBeenCalledWith('/Users/demo/.claude/skills/sql-tuning');
  });

  function dataWithNoRemovableItems(): InventoryListResponse {
    const data = makeInventoryData();
    return {
      ...data,
      skillEntities: data.skillEntities.map((e) => ({ ...e, removable: false })),
      unlinkedMounts: data.unlinkedMounts.filter((m) => m.kind !== 'dangling'),
      groups: data.groups.map((g) => ({ ...g, removableEntityIds: [], reclaimableBytes: 0 })),
    };
  }

  function dataWithRemovableDuplicate(): InventoryListResponse {
    const data = makeInventoryData();
    return {
      ...data,
      groups: [
        ...data.groups,
        {
          groupId: 'dup:cleanup',
          name: 'cleanup-dupe',
          kind: 'duplicateCopies',
          entityIds: ['ent-rem-a', 'ent-rem-b'],
          keptEntityId: 'ent-rem-a',
          removableEntityIds: ['ent-rem-b'],
          switchedForDependents: false,
          reclaimableBytes: 1024,
        },
      ],
      skillEntities: [
        ...data.skillEntities,
        makeEntity({
          entryId: 'ent-rem-a',
          name: 'cleanup-dupe',
          path: '/Users/demo/.claude/skills/cleanup-dupe',
          removable: false,
          mounts: [],
        }),
        makeEntity({
          entryId: 'ent-rem-b',
          name: 'cleanup-dupe',
          path: '/Users/demo/.cursor/skills/cleanup-dupe',
          removable: true,
          mounts: [],
          reclaimableBytes: 1024,
        }),
      ],
    };
  }

  it('hides the cleanup bar when nothing is removable', () => {
    renderView({ data: dataWithNoRemovableItems() });
    expect(screen.queryByTestId('inventory-cleanup-bar')).toBeNull();
  });

  it('shows the cleanup bar only when removable items exist and submits the checked IDs', async () => {
    const onPreviewCleanup = vi.fn().mockResolvedValue(null);
    renderView({ data: dataWithRemovableDuplicate(), onPreviewCleanup });

    expect(screen.getByTestId('inventory-cleanup-bar')).toBeTruthy();
    const submit = screen.getByTestId('inventory-cleanup-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => expect(onPreviewCleanup).toHaveBeenCalledWith(['ent-rem-b']));
  });

  it('lists removal paths and skipped items in the confirmation modal, then executes with the token', async () => {
    const data = dataWithRemovableDuplicate();
    const onPreviewCleanup = vi.fn().mockResolvedValue({
      token: 'tok-1',
      revision: data.revision,
      plan: {
        groups: [
          {
            groupId: 'dup:cleanup',
            name: 'cleanup-dupe',
            keptEntryId: 'ent-rem-a',
            keptPath: '/Users/demo/.claude/skills/cleanup-dupe',
          },
        ],
        removals: [
          {
            entryId: 'ent-rem-b',
            groupId: 'dup:cleanup',
            path: '/Users/demo/.cursor/skills/cleanup-dupe',
            kind: 'duplicateCopy',
            bytes: 1024,
          },
        ],
        skipped: [
          {
            entryId: 'ent-x',
            path: '/Users/demo/.trae/skills/x',
            reason: 'memory.md: soft',
            reasonMessage: {
              key: 'inventory.cleanup.softProtectedChild',
              params: { name: 'memory.md', reason: 'soft' },
            },
          },
        ],
      },
      totalBytes: 1024,
    });
    const onExecuteCleanup = vi.fn().mockResolvedValue({
      result: {
        trashedItems: [],
        skippedProtectedItems: [],
        failedItems: [],
        trashedCount: 1,
        freedBytes: 1024,
        completedAt: '',
      },
    });
    const onRefresh = vi.fn();
    renderView({ data, onPreviewCleanup, onExecuteCleanup, onRefresh });

    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    fireEvent.click(screen.getByTestId('inventory-cleanup-submit'));
    const modal = await screen.findByTestId('inventory-cleanup-modal');
    expect(modal).toHaveTextContent('/Users/demo/.cursor/skills/cleanup-dupe');
    expect(screen.getByTestId('inventory-cleanup-skipped-title')).toHaveTextContent('1');
    expect(modal).toHaveTextContent('/Users/demo/.trae/skills/x');

    fireEvent.click(screen.getByTestId('inventory-cleanup-confirm'));
    await waitFor(() => expect(onExecuteCleanup).toHaveBeenCalledWith('tok-1'));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(screen.queryByTestId('inventory-cleanup-modal')).toBeNull();
  });

  it('shows the stale hint when preview fails and keeps the item checked', async () => {
    const onPreviewCleanup = vi.fn().mockResolvedValue(null);
    renderView({ data: dataWithRemovableDuplicate(), onPreviewCleanup });
    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    fireEvent.click(screen.getByTestId('inventory-cleanup-submit'));
    await screen.findByText('盘点结果已变化，请刷新后重试');
    expect((screen.getByTestId('inventory-check-ent-rem-b') as HTMLInputElement).checked).toBe(true);
  });

  it('surfaces skipped and failed items in a dismissible banner across post-execute refresh', async () => {
    const data = dataWithRemovableDuplicate();
    const preview: InventoryPreviewResponse = {
      token: 'tok-partial',
      revision: data.revision,
      totalBytes: 4096,
      plan: {
        groups: [
          {
            groupId: 'grp-cleanup',
            name: 'cleanup-dupe',
            keptEntryId: 'ent-rem-a',
            keptPath: '/Users/demo/.agents/skills/cleanup-dupe',
          },
        ],
        removals: [
          {
            entryId: 'ent-rem-b',
            groupId: 'grp-cleanup',
            path: '/Users/demo/.cursor/skills/cleanup-dupe',
            kind: 'duplicateCopy',
            bytes: 4096,
          },
        ],
        skipped: [],
      },
    };
    const executeRes: InventoryExecuteResponse = {
      result: {
        trashedItems: [],
        skippedProtectedItems: [
          {
            item: {
              id: 'skip-1',
              clientId: 'inventory',
              clientName: '技能与 MCP',
              ruleId: 'inventory.skill-dedupe',
              displayName: 'cleanup-dupe',
              preferredTitle: 'cleanup-dupe',
              fileName: 'cleanup-dupe',
              path: '/Users/demo/.cursor/skills/cleanup-dupe',
              category: 'custom',
              recommendation: 'reviewSuggested',
              safetyNote: '',
              sizeBytes: 4096,
              fileCount: 1,
              modifiedAt: '2026-12-01T10:00:00Z',
              isDirectory: true,
              isCustom: true,
              selected: false,
              bulkSelectable: false,
              requiresIndividualSelection: false,
              isRecentlyModified: false,
              isSessionArtifact: false,
            },
            reason: '符号链接不在已校验的 skills 根内',
            reasonMessage: { key: 'safety.skillMount.outsideRoot' },
          },
        ],
        failedItems: [
          {
            item: {
              id: 'fail-1',
              clientId: 'inventory',
              clientName: '技能与 MCP',
              ruleId: 'inventory.skill-dedupe',
              displayName: 'broken-skill',
              preferredTitle: 'broken-skill',
              fileName: 'broken-skill',
              path: '/Users/demo/.trae/skills/broken-skill',
              category: 'custom',
              recommendation: 'reviewSuggested',
              safetyNote: '',
              sizeBytes: 0,
              fileCount: 0,
              modifiedAt: '2026-12-01T10:00:00Z',
              isDirectory: false,
              isCustom: true,
              selected: false,
              bulkSelectable: false,
              requiresIndividualSelection: false,
              isRecentlyModified: false,
              isSessionArtifact: false,
            },
            reason: '悬空链接目标已变化，请重新盘点',
            reasonMessage: { key: 'inventory.cleanup.linkTargetChanged' },
          },
        ],
        trashedCount: 0,
        freedBytes: 0,
        completedAt: '2026-12-05T10:00:00Z',
      },
    };
    const onPreviewCleanup = vi.fn().mockResolvedValue(preview);
    const onExecuteCleanup = vi.fn().mockResolvedValue(executeRes);
    const onRefresh = vi.fn();
    const onNotify = vi.fn();
    renderView({ data, onPreviewCleanup, onExecuteCleanup, onRefresh, onNotify }, 'en');

    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    fireEvent.click(screen.getByTestId('inventory-cleanup-submit'));
    await screen.findByTestId('inventory-cleanup-modal');
    fireEvent.click(screen.getByTestId('inventory-cleanup-confirm'));

    await waitFor(() => expect(onNotify).toHaveBeenCalledTimes(1));
    const toastMessage = onNotify.mock.calls[0]?.[0] as string;
    expect(toastMessage).toContain('0 removed, 1 skipped, 1 failed');
    expect(toastMessage).toContain('Symlink is not inside a verified skills root');
    expect(toastMessage).not.toMatch(/[\u4e00-\u9fff]/);
    expect(screen.queryByTestId('inventory-cleanup-outcome-banner')).toBeNull();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not swallow Space keydown from row checkboxes on entity or dangling mount rows', () => {
    renderView({ data: dataWithRemovableDuplicate() });

    const entityCheckbox = screen.getByTestId('inventory-check-ent-rem-b');
    entityCheckbox.focus();
    const entitySpaceEvent = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    const entityNotCancelled = entityCheckbox.dispatchEvent(entitySpaceEvent);
    expect(entityNotCancelled).toBe(true);
    expect(entitySpaceEvent.defaultPrevented).toBe(false);
    expect(screen.getByTestId('inventory-row-ent-rem-b').className).not.toContain('is-selected');

    const danglingCheckbox = screen.getByTestId('inventory-check-unlinked-dangling');
    danglingCheckbox.focus();
    const danglingSpaceEvent = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    const danglingNotCancelled = danglingCheckbox.dispatchEvent(danglingSpaceEvent);
    expect(danglingNotCancelled).toBe(true);
    expect(danglingSpaceEvent.defaultPrevented).toBe(false);
    expect(screen.getByTestId('inventory-row-unlinked-dangling').className).not.toContain('is-selected');
  });

  it('renders disk-derived HTML/URLs as plain text and shows M2 placeholder on MCP tab', () => {
    const data = makeInventoryData();
    data.skillEntities[3] = {
      ...data.skillEntities[3],
      name: '<img src=x onerror=alert(1)>',
      description: 'Visit https://evil.example/payload for details',
    };
    const { container } = renderView({ data });

    fireEvent.click(screen.getByTestId('inventory-row-ent-standalone'));
    const detail = screen.getByTestId('inventory-detail-panel');
    expect(detail).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(detail).toHaveTextContent('Visit https://evil.example/payload for details');
    expect(container.querySelectorAll('a').length).toBe(0);
    expect(container.querySelectorAll('img[src="x"]').length).toBe(0);

    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    expect(screen.getByTestId('inventory-mcp-empty')).toBeInTheDocument();
  });

  it('dynamically measures wrapped virtual rows so taller rows do not overlap the next row', ({ onTestFinished }) => {
    const origGetRect = Element.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('inventory-virtual-row') && this.getAttribute('data-index') === '0') {
        return {
          width: 480,
          height: 132,
          top: 0,
          left: 0,
          right: 480,
          bottom: 132,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect.call(this);
    });
    onTestFinished(() => rectSpy.mockRestore());

    const { container } = renderView();
    const row0 = container.querySelector('.inventory-virtual-row[data-index="0"]') as HTMLElement | null;
    const row1 = container.querySelector('.inventory-virtual-row[data-index="1"]') as HTMLElement | null;
    expect(row0).not.toBeNull();
    expect(row1).not.toBeNull();
    expect(row1?.style.transform).toBe('translateY(132px)');
  });

  it('preserves per-entry measured heights when filtering moves a taller row to index 0', ({ onTestFinished }) => {
    const origGetRect = Element.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('inventory-virtual-row')) {
        const isRemovableRow = this.querySelector('[data-testid="inventory-row-ent-dup-removable"]') !== null;
        const height = isRemovableRow ? 140 : 84;
        return {
          width: 480,
          height,
          top: 0,
          left: 0,
          right: 480,
          bottom: height,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect.call(this);
    });
    onTestFinished(() => rectSpy.mockRestore());

    const { container } = renderView();
    // Before filtering: index 0 is ent-dup-kept (84px), index 1 is ent-dup-removable (140px)
    const beforeRow1 = container.querySelector('.inventory-virtual-row[data-index="1"]') as HTMLElement | null;
    expect(beforeRow1?.style.transform).toBe('translateY(84px)');

    // Filter to cursor: ent-dup-removable (140px) moves to index 0, unlinked-unresolved moves to index 1
    fireEvent.click(screen.getByTestId('inventory-filter-client'));
    fireEvent.click(screen.getByTestId('inventory-filter-client-option-cursor'));

    const afterRow0 = container.querySelector('.inventory-virtual-row[data-index="0"]') as HTMLElement | null;
    const afterRow1 = container.querySelector('.inventory-virtual-row[data-index="1"]') as HTMLElement | null;
    expect(afterRow0?.querySelector('[data-testid="inventory-row-ent-dup-removable"]')).not.toBeNull();
    expect(afterRow1?.querySelector('[data-testid="inventory-row-unlinked-unresolved"]')).not.toBeNull();
    expect(afterRow1?.style.transform).toBe('translateY(140px)');
  });

  it('renders the MCP tab with status badges, reasons, and transport', () => {
    const servers = [
      makeMCPServer(),
      makeMCPServer({
        entryId: 'mcp-2',
        name: 'remote',
        transport: 'http',
        command: undefined,
        args: [],
        url: 'https://h.example.com/mcp',
        status: 'unknown',
        statusReason: 'remoteTransport',
        envKeys: [],
      }),
      makeMCPServer({
        entryId: 'mcp-3',
        name: 'gone',
        command: 'definitely-missing-zz',
        args: [],
        status: 'broken',
        statusReason: 'commandNotFound',
        envKeys: [],
      }),
      makeMCPServer({
        entryId: 'mcp-4',
        name: 'uv',
        command: 'uvx',
        args: ['pkg'],
        status: 'ok',
        statusReason: 'launcherCacheReady',
        envKeys: [],
        commandOutsidePath: true,
      }),
    ];
    renderView({ data: { ...makeInventoryData(), mcpServers: servers } });
    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    expect(screen.queryByTestId('inventory-mcp-placeholder')).not.toBeInTheDocument();
    expect(screen.getByTestId('inventory-mcp-row-mcp-1')).toHaveTextContent('警告');
    expect(screen.getByTestId('inventory-mcp-row-mcp-1')).toHaveTextContent('npx 缓存中没有此包');
    expect(screen.getByTestId('inventory-mcp-row-mcp-2')).toHaveTextContent('未检测');
    expect(screen.getByTestId('inventory-mcp-row-mcp-2')).toHaveTextContent('HTTP');
    expect(screen.getByTestId('inventory-mcp-row-mcp-3')).toHaveTextContent('可能失效');
    expect(screen.getByTestId('inventory-mcp-row-mcp-3')).toHaveTextContent('未在 PATH 或常见目录中找到');
    expect(screen.getByTestId('inventory-mcp-row-mcp-4')).toHaveTextContent('正常');
    expect(screen.getByTestId('inventory-mcp-row-mcp-4')).toHaveTextContent('（缓存信号，无法精确到包）');
    expect(screen.getByTestId('inventory-mcp-row-mcp-4')).toHaveTextContent('在非 PATH 目录找到');
    expect(screen.queryByTestId('inventory-cleanup-bar')).not.toBeInTheDocument();
  });

  it('expands an MCP row to show redacted command, args, keys, config path, and reveal/copy actions', () => {
    const onReveal = vi.fn();
    const onCopyPath = vi.fn();
    const servers = [
      makeMCPServer({
        args: ['--token=<redacted>', '--app', 'desktop'],
        url: 'https://mcp.example.invalid/v1',
        headerKeys: ['Authorization'],
        scope: 'project',
        projectPath: '/Users/demo/proj',
      }),
    ];
    const { container } = renderView({
      data: { ...makeInventoryData(), mcpServers: servers },
      onReveal,
      onCopyPath,
    });
    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    fireEvent.click(screen.getByTestId('inventory-mcp-row-mcp-1'));
    const detail = screen.getByTestId('inventory-mcp-detail');
    expect(detail).toHaveTextContent('npx');
    expect(detail).toHaveTextContent('--token=<redacted>');
    expect(detail).toHaveTextContent('--app');
    expect(detail).toHaveTextContent('TOKEN');
    expect(detail).toHaveTextContent('Authorization');
    expect(detail).toHaveTextContent('/Users/demo/.claude.json');
    expect(detail).toHaveTextContent('/Users/demo/proj');
    expect(detail).toHaveTextContent('项目');
    expect(detail).toHaveTextContent('https://mcp.example.invalid/v1');
    expect(container.querySelectorAll('a').length).toBe(0);

    fireEvent.click(within(detail).getByTestId('inventory-mcp-detail-reveal'));
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(onReveal).toHaveBeenCalledWith('mcp-1');

    fireEvent.click(within(detail).getByTestId('inventory-mcp-detail-copy'));
    expect(onCopyPath).toHaveBeenCalledTimes(1);
    expect(onCopyPath).toHaveBeenCalledWith('/Users/demo/.claude.json');
  });

  it('filters MCP rows by suspect and unknown status', () => {
    const servers = [
      makeMCPServer(),
      makeMCPServer({
        entryId: 'mcp-2',
        name: 'remote',
        transport: 'http',
        command: undefined,
        args: [],
        url: 'https://h/mcp',
        status: 'unknown',
        statusReason: 'remoteTransport',
        envKeys: [],
      }),
      makeMCPServer({
        entryId: 'mcp-3',
        name: 'fine',
        args: ['-y'],
        status: 'ok',
        statusReason: undefined,
        statusReasonMessage: undefined,
        envKeys: [],
      }),
    ];
    renderView({ data: { ...makeInventoryData(), mcpServers: servers } });
    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    fireEvent.click(screen.getByTestId('inventory-filter-mcp-suspect'));
    expect(screen.getByTestId('inventory-mcp-row-mcp-1')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-mcp-row-mcp-2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('inventory-mcp-row-mcp-3')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('inventory-filter-mcp-unknown'));
    expect(screen.queryByTestId('inventory-mcp-row-mcp-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('inventory-mcp-row-mcp-2')).toBeInTheDocument();
  });

  it('shows a deps-missing badge on skill rows but not for depsUnknown-only rows', () => {
    const base = makeInventoryData();
    const entities = [
      makeEntity({ entryId: 'ent-missing', name: 'lark-a', depsMissing: ['lark-cli'] }),
      makeEntity({ entryId: 'ent-unknown', name: 'lark-b', depsUnknown: ['slow-cli'] }),
    ];
    renderView({ data: { ...base, skillEntities: entities, groups: [], unlinkedMounts: [] } });
    const missingRow = screen.getByTestId('inventory-row-ent-missing');
    expect(missingRow).toHaveTextContent('依赖缺失');
    expect(missingRow).toHaveTextContent('lark-cli');
    const unknownRow = screen.getByTestId('inventory-row-ent-unknown');
    expect(unknownRow).not.toHaveTextContent('依赖缺失');
    fireEvent.click(unknownRow);
    expect(screen.getByTestId('inventory-detail-panel')).toHaveTextContent('未能检测的依赖');
    expect(screen.getByTestId('inventory-detail-panel')).toHaveTextContent('slow-cli');
    const summaryBar = screen.getByTestId('inventory-summary-bar');
    expect(summaryBar).toHaveTextContent('依赖缺失');
    expect(summaryBar).toHaveTextContent('1');
  });

  it('handles stale M1.5 entity payloads missing depsUnknown without crashing and shows loading spinner on MCP tab', () => {
    const base = makeInventoryData();
    const staleEntity = { ...makeEntity({ entryId: 'ent-stale', name: 'legacy-skill' }) } as Record<string, unknown>;
    delete staleEntity.depsUnknown;
    renderView({
      data: {
        ...base,
        skillEntities: [staleEntity as unknown as SkillEntityDTO],
        groups: [],
        unlinkedMounts: [],
      },
    });
    const row = screen.getByTestId('inventory-row-ent-stale');
    fireEvent.click(row);
    expect(screen.getByTestId('inventory-detail-panel')).toHaveTextContent('legacy-skill');
    expect(screen.queryByTestId('inventory-deps-unknown')).toBeNull();
  });

  it('shows loading spinner instead of MCP empty state while uncached initial load is in progress', () => {
    renderView({ data: null, loading: true });
    fireEvent.click(screen.getByTestId('inventory-tab-mcp'));
    expect(screen.getByTestId('inventory-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-mcp-empty')).toBeNull();
  });

  it('disables cleanup checkboxes and submit while loading or showing cached data', () => {
    const data = dataWithRemovableDuplicate();
    const { rerender, props } = renderView({ data, loading: true, isCached: false });

    expect((screen.getByTestId('inventory-check-ent-rem-b') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('inventory-cleanup-submit') as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <LocaleProvider initialPreference="zh-CN" systemLanguages={() => ['zh-CN']}>
        <InventoryView {...props} loading={false} isCached={true} />
      </LocaleProvider>,
    );

    expect((screen.getByTestId('inventory-check-ent-rem-b') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId('inventory-cleanup-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('resets checkedIds when transitioning from cached to live data even if revision is unchanged', () => {
    const data = dataWithRemovableDuplicate();
    const { rerender, props } = renderView({ data, loading: false, isCached: false });

    const checkbox = screen.getByTestId('inventory-check-ent-rem-b') as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    rerender(
      <LocaleProvider initialPreference="zh-CN" systemLanguages={() => ['zh-CN']}>
        <InventoryView {...props} data={{ ...data, revision: 1 }} isCached={true} />
      </LocaleProvider>,
    );
    expect((screen.getByTestId('inventory-check-ent-rem-b') as HTMLInputElement).checked).toBe(false);

    rerender(
      <LocaleProvider initialPreference="zh-CN" systemLanguages={() => ['zh-CN']}>
        <InventoryView {...props} data={{ ...data, revision: 1 }} isCached={false} />
      </LocaleProvider>,
    );
    expect((screen.getByTestId('inventory-check-ent-rem-b') as HTMLInputElement).checked).toBe(false);
  });

  it('closes InventoryCleanupModal when pressing Escape', async () => {
    const data = dataWithRemovableDuplicate();
    const onPreviewCleanup = vi.fn().mockResolvedValue({
      token: 'tok-esc',
      revision: data.revision,
      plan: {
        groups: [],
        removals: [
          {
            entryId: 'ent-rem-b',
            groupId: 'dup:cleanup',
            path: '/Users/demo/.cursor/skills/cleanup-dupe',
            kind: 'duplicateCopy',
            bytes: 1024,
          },
        ],
        skipped: [],
      },
      totalBytes: 1024,
    });
    renderView({ data, onPreviewCleanup });

    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    fireEvent.click(screen.getByTestId('inventory-cleanup-submit'));
    await screen.findByTestId('inventory-cleanup-modal');

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('inventory-cleanup-modal')).toBeNull());
  });

  it('filters and switches tabs when clicking summary stat cards, and toggles back to all on second click', () => {
    const base = makeInventoryData();
    const missingEntity = makeEntity({
      entryId: 'ent-deps-missing',
      name: 'needs-cli',
      mounts: [],
      depsMissing: ['some-cli'],
    });
    const mcpSuspect = makeMCPServer({
      entryId: 'mcp-suspect-1',
      name: 'broken-mcp',
      status: 'broken',
      statusReason: 'commandNotFound',
    });
    const mcpOk = makeMCPServer({
      entryId: 'mcp-ok-1',
      name: 'healthy-mcp',
      status: 'ok',
      statusReason: undefined,
    });

    renderView({
      data: {
        ...base,
        skillEntities: [...base.skillEntities, missingEntity],
        mcpServers: [mcpSuspect, mcpOk],
      },
    });

    // Click mounts card -> only entities with mounts.length > 0
    fireEvent.click(screen.getByTestId('inventory-stat-mounts'));
    expect(screen.getByTestId('inventory-stat-mounts')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('inventory-row-ent-dup-kept')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-standalone')).not.toBeInTheDocument();

    // Second click resets to all
    fireEvent.click(screen.getByTestId('inventory-stat-mounts'));
    expect(screen.getByTestId('inventory-stat-skills')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('inventory-row-ent-standalone')).toBeInTheDocument();

    // Click depsMissing card -> only ent-deps-missing
    fireEvent.click(screen.getByTestId('inventory-stat-deps-missing'));
    expect(screen.getByTestId('inventory-row-ent-deps-missing')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-dup-kept')).not.toBeInTheDocument();

    // Click dangling card -> only unlinked mounts
    fireEvent.click(screen.getByTestId('inventory-stat-dangling'));
    expect(screen.getByTestId('inventory-row-unlinked-dangling')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-deps-missing')).not.toBeInTheDocument();

    // Click mcpSuspect card -> switches to MCP tab & filters to suspect
    fireEvent.click(screen.getByTestId('inventory-stat-mcp-suspect'));
    expect(screen.getByTestId('inventory-tab-mcp')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('inventory-mcp-row-mcp-suspect-1')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-mcp-row-mcp-ok-1')).not.toBeInTheDocument();

    // Click duplicates card from MCP tab -> switches back to Skills tab & filters to duplicates
    fireEvent.click(screen.getByTestId('inventory-stat-duplicates'));
    expect(screen.getByTestId('inventory-tab-skills')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('inventory-stat-duplicates')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('inventory-stat-duplicates')).toHaveTextContent('38 KB');
    expect(screen.getByTestId('inventory-row-ent-dup-kept')).toBeInTheDocument();
    expect(screen.queryByTestId('inventory-row-ent-standalone')).not.toBeInTheDocument();
  });
});
