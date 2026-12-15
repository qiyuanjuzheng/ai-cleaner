import {
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  HelpCircle,
  Lock,
  LockOpen,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { ClientLogo } from '../components/ClientLogo';
import { useI18n } from '../i18n';
import { localizeClientName as localizeClientNameWithT, localizeItem } from '../i18n/dtoLocalizers';
import {
  abbreviatePath,
  formatBytes,
  recommendationDisplayName,
  revealActionTitle,
} from '../lib/format';
import type { CoreClient } from '../rpc/client';
import { ScanNotFoundError } from '../rpc/client';
import type {
  CleanableItemDTO,
  PlatformKind,
  ProjectSpaceItemKind,
  ProjectSpaceKind,
  ProjectSpaceSummaryDTO,
} from '../rpc/types';
import { classifyWorktreeStatus, type WorktreeStatusKind } from '../lib/worktreeStatus';

export interface ProjectSpaceCache {
  scanKey: string;
  projects: ProjectSpaceSummaryDTO[];
  filter: string;
  search: string;
  clientFilter?: string;
}

interface ProjectSpaceViewProps {
  visible: boolean;
  core: CoreClient;
  scanId: string | null;
  reportRevision: number;
  selectionRevision: number;
  isScanning: boolean;
  isCleaning: boolean;
  platform: PlatformKind;
  effectiveTheme?: 'light' | 'dark';
  initialClientId?: string | null;
  clientDisplayNames?: Readonly<Record<string, string>>;
  onClientFilterChange?: (clientId: string) => void;
  cacheRef?: { current: ProjectSpaceCache | null };
  onOpenAllWorktrees: () => void;
  onStartScan: () => void;
  onToggleItem: (item: CleanableItemDTO, projectId: string) => Promise<void>;
  onToggleSessionBatch?: (sessions: CleanableItemDTO[], selectAll: boolean) => Promise<void>;
  onToggleProtection: (projectId: string, enabled: boolean) => Promise<void>;
  onInspectFullTitle: (item: CleanableItemDTO) => void;
  onRevealItem: (item: CleanableItemDTO) => void;
  onScanNotFound: (error: ScanNotFoundError) => void;
  onError?: (error: unknown) => void;
}

type SpaceFilter = 'all' | 'gitRepo' | 'hasWorktrees' | 'workspace' | 'ephemeral';
type DetailKindFilter = 'all' | ProjectSpaceItemKind;

const KIND_ORDER: readonly ProjectSpaceItemKind[] = ['session', 'taskWorkspace', 'worktree'];
const PAGE_SIZE = 200;
const INITIAL_VISIBLE_PROJECTS = 60;
const CAPACITY_SEGMENTS = 4;
const CHART_TOKENS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)'] as const;

function inferItemKind(item: CleanableItemDTO): ProjectSpaceItemKind {
  if (item.projectSpaceKind) return item.projectSpaceKind;
  if (item.isWorktree) return 'worktree';
  if (item.isSessionArtifact) return 'taskWorkspace';
  return 'session';
}

function inferSpaceKind(project: ProjectSpaceSummaryDTO): ProjectSpaceKind {
  if (project.spaceKind) return project.spaceKind;
  if (!project.workspacePath || project.projectId === 'unidentified') return 'unidentified';
  if (project.projectId.startsWith('git:')) return 'gitRepo';
  return 'workspace';
}

function renderProjectSpaceIcon(
  spaceKind: ProjectSpaceSummaryDTO['spaceKind'],
  protection: ProjectSpaceSummaryDTO['protection']
) {
  if (spaceKind === 'unidentified') {
    return <HelpCircle size={16} style={{ color: 'var(--text-tertiary)' }} />;
  }
  if (protection === 'full') {
    return <Lock size={16} style={{ color: 'var(--fill-risk)' }} />;
  }
  if (protection === 'partial') {
    return <ShieldAlert size={16} style={{ color: 'var(--fill-review)' }} />;
  }
  if (spaceKind === 'gitRepo') {
    return <FolderGit2 size={16} style={{ color: 'var(--cat-sessions)' }} />;
  }
  if (spaceKind === 'ephemeral') {
    return <Box size={16} style={{ color: 'var(--text-tertiary)' }} />;
  }
  return <Folder size={16} style={{ color: 'var(--text-secondary)' }} />;
}

export function ProjectSpaceView({
  visible,
  core,
  scanId,
  reportRevision,
  selectionRevision,
  isScanning,
  isCleaning,
  platform,
  effectiveTheme = 'light',
  initialClientId = null,
  clientDisplayNames,
  onClientFilterChange,
  cacheRef,
  onOpenAllWorktrees,
  onStartScan,
  onToggleItem,
  onToggleSessionBatch,
  onToggleProtection,
  onInspectFullTitle,
  onRevealItem,
  onScanNotFound,
  onError,
}: ProjectSpaceViewProps) {
  const { t, locale, translator } = useI18n();
  const currentScanKey = scanId ? `${scanId}:${reportRevision}` : null;
  const cachedForCurrentScan =
    currentScanKey && cacheRef?.current?.scanKey === currentScanKey ? cacheRef.current : null;

  const [projects, setProjects] = useState<ProjectSpaceSummaryDTO[]>(
    () => cachedForCurrentScan?.projects ?? []
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [loadingProjects, setLoadingProjects] = useState(
    () => Boolean(visible && currentScanKey && !cachedForCurrentScan)
  );

  const [spaceFilter, setSpaceFilter] = useState<SpaceFilter>(
    () => (cachedForCurrentScan?.filter as SpaceFilter | undefined) ?? 'all'
  );
  const [clientFilter, setClientFilter] = useState<string>(
    () => initialClientId ?? cachedForCurrentScan?.clientFilter ?? ''
  );
  const [clientMenuOpen, setClientMenuOpen] = useState(false);
  const clientMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const [searchQuery, setSearchQuery] = useState(() => cachedForCurrentScan?.search ?? '');
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_PROJECTS);
  const [detailKindFilter, setDetailKindFilter] = useState<DetailKindFilter>('all');

  const [items, setItems] = useState<CleanableItemDTO[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [loadingItems, setLoadingItems] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const listRequestSeq = useRef(0);
  const itemsRequestSeq = useRef(0);
  const loadedProjectIdRef = useRef<string | null>(null);
  const loadedScanIdRef = useRef<string | null>(null);
  const filterSnapshotRef = useRef({ spaceFilter, searchQuery, clientFilter });
  filterSnapshotRef.current = { spaceFilter, searchQuery, clientFilter };

  const isBusy = isScanning || isCleaning;

  useEffect(() => {
    if (!clientMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || clientMenuWrapRef.current?.contains(target)) return;
      setClientMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setClientMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [clientMenuOpen]);

  useEffect(() => {
    if (initialClientId !== null && initialClientId !== undefined) {
      setClientFilter(initialClientId);
    }
  }, [initialClientId]);

  useEffect(() => {
    if (!cacheRef?.current || !currentScanKey || cacheRef.current.scanKey !== currentScanKey) return;
    cacheRef.current.filter = spaceFilter;
    cacheRef.current.search = searchQuery;
    cacheRef.current.clientFilter = clientFilter;
  }, [cacheRef, clientFilter, currentScanKey, searchQuery, spaceFilter]);

  useEffect(() => {
    if (!visible) return;
    if (!scanId || !currentScanKey) {
      setProjects([]);
      setSelectedProjectId(null);
      setItems([]);
      setTotalItems(0);
      setLoadingProjects(false);
      return;
    }
    if (cacheRef?.current?.scanKey === currentScanKey) {
      const cached = cacheRef.current.projects;
      setProjects(cached);
      setSelectedProjectId((prev) =>
        prev && cached.some((p) => p.projectId === prev) ? prev : null
      );
      setLoadingProjects(false);
      return;
    }
    const seq = ++listRequestSeq.current;
    let cancelled = false;
    setLoadingProjects(true);
    void (async () => {
      try {
        const res = await core.listProjectSpaces(scanId);
        if (cancelled || listRequestSeq.current !== seq) return;
        const nextProjects = res.projects ?? [];
        if (cacheRef) {
          cacheRef.current = {
            scanKey: currentScanKey,
            projects: nextProjects,
            filter: filterSnapshotRef.current.spaceFilter,
            search: filterSnapshotRef.current.searchQuery,
            clientFilter: filterSnapshotRef.current.clientFilter,
          };
        }
        setProjects(nextProjects);
        setSelectedProjectId((prev) =>
          prev && nextProjects.some((p) => p.projectId === prev) ? prev : null
        );
      } catch (err) {
        if (!cancelled && listRequestSeq.current === seq) {
          if (err instanceof ScanNotFoundError) {
            onScanNotFound(err);
          } else {
            onError?.(err);
          }
        }
      } finally {
        if (!cancelled && listRequestSeq.current === seq) {
          setLoadingProjects(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cacheRef, core, currentScanKey, onError, onScanNotFound, scanId, visible]);

  useEffect(() => {
    setDetailKindFilter('all');
  }, [selectedProjectId]);

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_PROJECTS);
  }, [clientFilter, spaceFilter, searchQuery, scanId]);

  useEffect(() => {
    if (!visible || !scanId || !selectedProjectId) {
      loadedProjectIdRef.current = null;
      loadedScanIdRef.current = null;
      setItems([]);
      setTotalItems(0);
      setLoadingItems(false);
      return;
    }
    const seq = ++itemsRequestSeq.current;
    let cancelled = false;
    const isProjectSwitch =
      loadedProjectIdRef.current !== selectedProjectId || loadedScanIdRef.current !== scanId;
    if (isProjectSwitch) {
      setLoadingItems(true);
    }
    void (async () => {
      try {
        const res = await core.queryItems({
          scanId,
          scope: { kind: 'projectSpace', projectId: selectedProjectId },
          offset: 0,
          limit: PAGE_SIZE,
        });
        if (cancelled || itemsRequestSeq.current !== seq) return;
        loadedProjectIdRef.current = selectedProjectId;
        loadedScanIdRef.current = scanId;
        setItems(res.items);
        setTotalItems(res.total);
      } catch (err) {
        if (!cancelled && itemsRequestSeq.current === seq) {
          if (err instanceof ScanNotFoundError) {
            onScanNotFound(err);
          } else {
            onError?.(err);
          }
        }
      } finally {
        if (!cancelled && itemsRequestSeq.current === seq) {
          setLoadingItems(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [core, onError, onScanNotFound, reportRevision, scanId, selectedProjectId, selectionRevision, visible]);

  const handleToggleItemOptimistic = useCallback(
    (item: CleanableItemDTO, projectId: string) => {
      if (item.hardProtectionReason || isBusy) return;
      if (item.selected || item.recommendation !== 'notRecommended') {
        setItems((prev) =>
          prev.map((entry) => (entry.id === item.id ? { ...entry, selected: !entry.selected } : entry))
        );
      }
      void onToggleItem(item, projectId);
    },
    [isBusy, onToggleItem]
  );

  const handleToggleSessionsOptimistic = useCallback(
    (sessions: CleanableItemDTO[], selectAll: boolean) => {
      if (!onToggleSessionBatch || isBusy) return;
      const targetIds = new Set(
        sessions
          .filter(
            (s) =>
              s.bulkSelectable &&
              !s.hardProtectionReason &&
              s.recommendation !== 'notRecommended' &&
              (selectAll ? !s.selected : s.selected)
          )
          .map((s) => s.id)
      );
      if (targetIds.size === 0) return;
      setItems((prev) =>
        prev.map((entry) => (targetIds.has(entry.id) ? { ...entry, selected: selectAll } : entry))
      );
      void onToggleSessionBatch(sessions, selectAll);
    },
    [isBusy, onToggleSessionBatch]
  );

  const handleLoadMore = useCallback(async () => {
    if (!scanId || !selectedProjectId || loadingMore || items.length >= totalItems) return;
    const seq = itemsRequestSeq.current;
    setLoadingMore(true);
    try {
      const res = await core.queryItems({
        scanId,
        scope: { kind: 'projectSpace', projectId: selectedProjectId },
        offset: items.length,
        limit: PAGE_SIZE,
      });
      if (itemsRequestSeq.current !== seq) return;
      setItems((prev) => {
        const seen = new Set(prev.map((entry) => entry.id));
        const next = res.items.filter((entry) => !seen.has(entry.id));
        return [...prev, ...next];
      });
      setTotalItems(res.total);
    } catch (err) {
      if (err instanceof ScanNotFoundError) {
        onScanNotFound(err);
      } else {
        onError?.(err);
      }
    } finally {
      setLoadingMore(false);
    }
  }, [core, items.length, loadingMore, onError, onScanNotFound, scanId, selectedProjectId, totalItems]);

  const localizeProjectName = useCallback(
    (project: ProjectSpaceSummaryDTO) =>
      project.workspacePath ? project.name : t('projectSpace.unidentified'),
    [t]
  );

  const globalStats = useMemo(() => {
    let identifiedBytes = 0;
    let recommendedBytes = 0;
    let gitRepoCount = 0;
    let workspaceCount = 0;
    let ephemeralCount = 0;
    let hasWorktreesProjectCount = 0;
    let totalWorktrees = 0;
    for (const p of projects) {
      identifiedBytes += p.identifiedBytes;
      recommendedBytes += p.recommendedBytes;
      const kind = inferSpaceKind(p);
      if (kind === 'gitRepo') gitRepoCount += 1;
      else if (kind === 'workspace') workspaceCount += 1;
      else if (kind === 'ephemeral') ephemeralCount += 1;
      const wt = p.worktreeCount ?? 0;
      if (wt > 0) {
        hasWorktreesProjectCount += 1;
        totalWorktrees += wt;
      }
    }
    return {
      identifiedBytes,
      recommendedBytes,
      gitRepoCount,
      workspaceCount,
      ephemeralCount,
      hasWorktreesProjectCount,
      totalWorktrees,
    };
  }, [projects]);

  const capacitySegments = useMemo(() => {
    const total = globalStats.identifiedBytes;
    if (total <= 0) return [];
    const positive = projects.filter((p) => p.identifiedBytes > 0);
    const top = positive.slice(0, CAPACITY_SEGMENTS);
    const topBytes = top.reduce((sum, p) => sum + p.identifiedBytes, 0);
    const remainder = Math.max(0, total - topBytes);

    const segments: Array<{
      key: string;
      projectId: string | null;
      label: string;
      bytes: number;
      pct: number;
      color: string;
    }> = top.map((p, idx) => ({
      key: p.projectId,
      projectId: p.projectId,
      label: localizeProjectName(p),
      bytes: p.identifiedBytes,
      pct: (p.identifiedBytes / total) * 100,
      color: CHART_TOKENS[idx % CHART_TOKENS.length],
    }));

    if (remainder > 0 && positive.length > CAPACITY_SEGMENTS) {
      segments.push({
        key: '_other',
        projectId: null,
        label: t('projectSpace.capacity.other'),
        bytes: remainder,
        pct: (remainder / total) * 100,
        color: 'var(--border-rim)',
      });
    }
    return segments;
  }, [globalStats.identifiedBytes, localizeProjectName, projects, t]);

  const resolveClientLabel = useCallback(
    (clientId: string) =>
      localizeClientNameWithT(clientId, clientDisplayNames?.[clientId] ?? clientId, t, locale),
    [clientDisplayNames, t, locale]
  );

  const availableClients = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of projects) {
      for (const cid of p.clientIds ?? []) {
        counts.set(cid, (counts.get(cid) ?? 0) + 1);
      }
    }
    if (clientFilter && !counts.has(clientFilter)) counts.set(clientFilter, 0);
    return Array.from(counts.entries())
      .map(([id, count]) => ({ id, label: resolveClientLabel(id), count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, locale));
  }, [clientFilter, locale, projects, resolveClientLabel]);

  const applyClientFilter = useCallback(
    (next: string) => {
      setClientFilter(next);
      onClientFilterChange?.(next);
    },
    [onClientFilterChange]
  );

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projects.filter((project) => {
      if (clientFilter && !(project.clientIds ?? []).includes(clientFilter)) return false;
      const kind = inferSpaceKind(project);
      if (spaceFilter === 'gitRepo' && kind !== 'gitRepo') return false;
      if (spaceFilter === 'workspace' && kind !== 'workspace') return false;
      if (spaceFilter === 'ephemeral' && kind !== 'ephemeral') return false;
      if (spaceFilter === 'hasWorktrees' && (project.worktreeCount ?? 0) === 0) return false;
      if (!q) return true;
      const name = localizeProjectName(project).toLowerCase();
      const path = (project.workspacePath ?? '').toLowerCase();
      const clients = (project.clientIds ?? []).join(' ').toLowerCase();
      return name.includes(q) || path.includes(q) || clients.includes(q);
    });
  }, [clientFilter, localizeProjectName, projects, searchQuery, spaceFilter]);

  const maxVisibleBytes = useMemo(
    () => Math.max(1, ...filteredProjects.map((p) => p.identifiedBytes)),
    [filteredProjects]
  );

  const visibleProjects = useMemo(
    () => filteredProjects.slice(0, visibleCount),
    [filteredProjects, visibleCount]
  );

  const groupedItems = useMemo(() => {
    const groups = new Map<ProjectSpaceItemKind, CleanableItemDTO[]>();
    for (const kind of KIND_ORDER) groups.set(kind, []);
    for (const item of items) {
      if (clientFilter && item.clientId !== clientFilter) continue;
      const kind = inferItemKind(item);
      groups.get(kind)?.push(item);
    }
    return KIND_ORDER.map((kind) => ({
      kind,
      items: groups.get(kind) ?? [],
    })).filter((section) => section.items.length > 0);
  }, [clientFilter, items]);

  const visibleGroupedItems = useMemo(
    () =>
      detailKindFilter === 'all'
        ? groupedItems
        : groupedItems.filter((section) => section.kind === detailKindFilter),
    [detailKindFilter, groupedItems]
  );

  const kindHeading = useCallback(
    (kind: ProjectSpaceItemKind): string => {
      switch (kind) {
        case 'session':
          return t('projectSpace.kind.session');
        case 'taskWorkspace':
          return t('projectSpace.kind.taskWorkspace');
        case 'worktree':
          return t('projectSpace.kind.worktree');
      }
    },
    [t]
  );

  const worktreeStatusLabel = useCallback(
    (status: WorktreeStatusKind): string => {
      switch (status) {
        case 'clean':
          return t('worktrees.status.clean');
        case 'dirty':
          return t('worktrees.status.dirty');
        case 'unmerged':
          return t('worktrees.status.unmerged');
        case 'dirtyAndUnmerged':
          return t('worktrees.status.dirtyAndUnmerged');
        case 'unknown':
          return t('worktrees.status.unknown');
        case 'protected':
          return t('worktrees.status.protected');
      }
    },
    [t]
  );

  const handleJumpToProject = useCallback((projectId: string) => {
    setSpaceFilter('all');
    setSearchQuery('');
    setSelectedProjectId(projectId);
  }, []);

  if (!visible) return null;

  const showPreScan = !scanId && !isScanning;
  const showScanning = isScanning;
  const showLoadingProjects = !showPreScan && !showScanning && loadingProjects && projects.length === 0;
  const showEmptyFound = !showPreScan && !showScanning && !loadingProjects && projects.length === 0;

  const filterTabs: Array<{ id: SpaceFilter; label: string; count: number }> = [
    { id: 'all', label: t('projectSpace.filter.all'), count: projects.length },
    ...(globalStats.gitRepoCount > 0
      ? [{ id: 'gitRepo' as const, label: t('projectSpace.filter.gitRepo'), count: globalStats.gitRepoCount }]
      : []),
    ...(globalStats.hasWorktreesProjectCount > 0
      ? [
          {
            id: 'hasWorktrees' as const,
            label: t('projectSpace.filter.hasWorktrees'),
            count: globalStats.hasWorktreesProjectCount,
          },
        ]
      : []),
    ...(globalStats.workspaceCount > 0
      ? [{ id: 'workspace' as const, label: t('projectSpace.filter.workspace'), count: globalStats.workspaceCount }]
      : []),
    ...(globalStats.ephemeralCount > 0
      ? [{ id: 'ephemeral' as const, label: t('projectSpace.filter.ephemeral'), count: globalStats.ephemeralCount }]
      : []),
  ];

  return (
    <section className="project-space-view" data-testid="project-space-view">
      <header className="project-space-topbar">
        <div className="worktrees-title-group">
          <div className="worktrees-title-icon" aria-hidden="true">
            <FolderGit2 size={18} />
          </div>
          <h1 className="worktrees-title">{t('projectSpace.title')}</h1>
          {scanId && !showLoadingProjects && (
            <span className="worktrees-summary-pill mono-num" data-testid="project-space-summary-pill">
              {t('projectSpace.countBadge', { count: projects.length })} · {formatBytes(globalStats.identifiedBytes)}
            </span>
          )}
        </div>

        <div className="worktrees-header-actions">
          <button
            type="button"
            className="toolbar-btn"
            onClick={onOpenAllWorktrees}
            data-testid="project-space-all-worktrees-btn"
          >
            <GitBranch size={14} />
            <span>{t('projectSpace.allWorktrees')}</span>
          </button>
        </div>
      </header>

      {showPreScan ? (
        <div className="project-space-empty" data-testid="project-space-pre-scan">
          <FolderGit2 size={32} style={{ color: 'var(--cat-sessions)' }} aria-hidden="true" />
          <h2>{t('projectSpace.empty.preScanTitle')}</h2>
          <p>{t('projectSpace.empty.preScanHint')}</p>
          <div className="project-space-empty-actions">
            <button
              type="button"
              className="btn-glow-primary"
              onClick={onStartScan}
              data-testid="project-space-start-scan-btn"
            >
              {t('worktrees.action.startScan')}
            </button>
          </div>
        </div>
      ) : showScanning ? (
        <div className="project-space-empty" data-testid="project-space-scanning">
          <p>{t('projectSpace.empty.scanning')}</p>
        </div>
      ) : showLoadingProjects ? (
        <div className="project-space-empty" data-testid="project-space-loading">
          <p>{t('projectSpace.loadingItems')}</p>
        </div>
      ) : showEmptyFound ? (
        <div className="project-space-empty" data-testid="project-space-empty">
          <FolderGit2 size={30} style={{ color: 'var(--text-tertiary)' }} aria-hidden="true" />
          <h2>{t('projectSpace.empty.noneFoundTitle')}</h2>
          <p>{t('projectSpace.empty.noneFoundHint')}</p>
          <div className="project-space-empty-actions">
            <button type="button" className="toolbar-btn" onClick={onOpenAllWorktrees}>
              <GitBranch size={14} />
              <span>{t('projectSpace.allWorktrees')}</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="page-scroll project-space-body" data-testid="project-space-list">
          {/* Global Space Capacity Strip */}
          {capacitySegments.length > 0 && (
            <section className="project-space-capacity-card" aria-label={t('projectSpace.capacity.title')}>
              <div className="project-space-capacity-head">
                <div className="project-space-capacity-primary">
                  <span className="project-space-capacity-total mono-num">
                    {formatBytes(globalStats.identifiedBytes)}
                  </span>
                  <span className="project-space-capacity-label">{t('projectSpace.identifiedLabel')}</span>
                </div>

                <div className="project-space-capacity-metrics">
                  {globalStats.recommendedBytes > 0 && (
                    <span className="project-space-metric-pill recommended mono-num">
                      {t('projectSpace.recommendedLabel')} {formatBytes(globalStats.recommendedBytes)}
                    </span>
                  )}
                  {globalStats.gitRepoCount > 0 && (
                    <span className="project-space-metric-pill mono-num">
                      {t('projectSpace.capacity.gitRepos', { count: globalStats.gitRepoCount })}
                    </span>
                  )}
                  {globalStats.totalWorktrees > 0 && (
                    <span className="project-space-metric-pill mono-num">
                      {t('projectSpace.capacity.worktrees', { count: globalStats.totalWorktrees })}
                    </span>
                  )}
                </div>
              </div>

              <div className="project-space-capacity-bar" role="presentation">
                {capacitySegments.map((seg) => (
                  <button
                    key={seg.key}
                    type="button"
                    className="project-space-capacity-seg"
                    disabled={!seg.projectId}
                    onClick={() => seg.projectId && handleJumpToProject(seg.projectId)}
                    style={{
                      width: `${Math.max(seg.pct, 1.5)}%`,
                      background: seg.color,
                    }}
                    title={`${seg.label} · ${formatBytes(seg.bytes)}`}
                    aria-label={`${seg.label} ${formatBytes(seg.bytes)}`}
                  />
                ))}
              </div>

              <div className="project-space-capacity-legend">
                {capacitySegments.map((seg) => (
                  <button
                    key={seg.key}
                    type="button"
                    className={`project-space-legend-item ${seg.projectId === selectedProjectId ? 'active' : ''}`}
                    disabled={!seg.projectId}
                    onClick={() => seg.projectId && handleJumpToProject(seg.projectId)}
                  >
                    <span className="project-space-legend-dot" style={{ background: seg.color }} aria-hidden="true" />
                    <span className="project-space-legend-name">{seg.label}</span>
                    <span className="project-space-legend-bytes mono-num">{formatBytes(seg.bytes)}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Filter & Search Toolbar */}
          <div className="project-space-toolbar">
            <div className="project-space-filters" role="tablist" aria-label={t('projectSpace.title')}>
              {filterTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={spaceFilter === tab.id}
                  className={`project-space-filter-pill ${spaceFilter === tab.id ? 'active' : ''}`}
                  onClick={() => setSpaceFilter(tab.id)}
                  data-testid={`project-space-filter-${tab.id}`}
                >
                  <span>{tab.label}</span>
                  <span className="project-space-filter-count mono-num">{tab.count}</span>
                </button>
              ))}
            </div>

            <div className="project-space-toolbar-right">
              {availableClients.length > 0 && (
                <div className="project-space-client-dropdown" ref={clientMenuWrapRef}>
                  <div className={`project-space-client-trigger-group ${clientFilter ? 'is-active' : ''}`}>
                    <button
                      type="button"
                      className="project-space-client-trigger"
                      aria-haspopup="listbox"
                      aria-expanded={clientMenuOpen}
                      aria-label={t('projectSpace.filter.clientAria')}
                      onClick={() => setClientMenuOpen((open) => !open)}
                      data-testid="project-space-client-select"
                    >
                      {clientFilter && (
                        <ClientLogo clientId={clientFilter} effectiveTheme={effectiveTheme} size={15} />
                      )}
                      <span className="project-space-client-trigger-label">
                        {clientFilter ? resolveClientLabel(clientFilter) : t('projectSpace.filter.allClients')}
                      </span>
                      <ChevronDown
                        size={13}
                        className={`project-space-client-chevron ${clientMenuOpen ? 'is-open' : ''}`}
                        aria-hidden="true"
                      />
                    </button>
                    {clientFilter && (
                      <button
                        type="button"
                        className="project-space-client-clear"
                        onClick={() => {
                          applyClientFilter('');
                          setClientMenuOpen(false);
                        }}
                        aria-label={t('projectSpace.filter.allClients')}
                        data-testid="project-space-client-filter-chip"
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>

                  {clientMenuOpen && (
                    <div
                      className="project-space-client-menu"
                      role="listbox"
                      aria-label={t('projectSpace.filter.clientAria')}
                      data-testid="project-space-client-menu"
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={clientFilter === ''}
                        className={`project-space-client-option ${clientFilter === '' ? 'is-selected' : ''}`}
                        onClick={() => {
                          applyClientFilter('');
                          setClientMenuOpen(false);
                        }}
                        data-testid="project-space-client-option-all"
                      >
                        <span className="project-space-client-option-main">
                          <span className="project-space-client-option-label">{t('projectSpace.filter.allClients')}</span>
                        </span>
                        <span className="project-space-client-option-meta mono-num">{projects.length}</span>
                        <span className="project-space-client-option-check" aria-hidden="true">
                          {clientFilter === '' ? <Check size={13} /> : null}
                        </span>
                      </button>
                      <div className="project-space-client-menu-sep" />
                      {availableClients.map((c) => {
                        const selected = clientFilter === c.id;
                        return (
                          <button
                            key={c.id}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className={`project-space-client-option ${selected ? 'is-selected' : ''}`}
                            onClick={() => {
                              applyClientFilter(c.id);
                              setClientMenuOpen(false);
                            }}
                            data-testid={`project-space-client-option-${c.id}`}
                          >
                            <span className="project-space-client-option-main">
                              <ClientLogo clientId={c.id} effectiveTheme={effectiveTheme} size={16} />
                              <span className="project-space-client-option-label">{c.label}</span>
                            </span>
                            <span className="project-space-client-option-meta mono-num">{c.count}</span>
                            <span className="project-space-client-option-check" aria-hidden="true">
                              {selected ? <Check size={13} /> : null}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <div className="search-box project-space-search">
                <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} aria-hidden="true" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('projectSpace.searchPlaceholder')}
                  aria-label={t('projectSpace.searchPlaceholder')}
                  data-testid="project-space-search-input"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="project-space-search-clear"
                    onClick={() => setSearchQuery('')}
                    aria-label={t('items.clearSearchAria')}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Ranked Full-Width Project Accordion List */}
          {filteredProjects.length === 0 ? (
            <div className="project-space-empty" data-testid="project-space-no-matches">
              <h2>{t('projectSpace.empty.noMatchesTitle')}</h2>
              <p>{t('projectSpace.empty.noMatchesHint')}</p>
            </div>
          ) : (
            <div className="project-space-ranked-list">
              {visibleProjects.map((project) => {
                const isExpanded = project.projectId === selectedProjectId;
                const displayName = localizeProjectName(project);
                const spaceKind = inferSpaceKind(project);
                const meterPct = Math.max(
                  project.identifiedBytes > 0 ? 4 : 0,
                  Math.round((project.identifiedBytes / maxVisibleBytes) * 100)
                );
                const realClientIds = (project.clientIds ?? []).filter((id) => id !== '_generic-worktrees');
                const visibleLogos = realClientIds.slice(0, 4);
                const extraLogos = Math.max(0, realClientIds.length - visibleLogos.length);
                const wtCount = project.worktreeCount ?? 0;
                const sessCount = project.sessionCount ?? 0;
                const taskCount = project.taskWorkspaceCount ?? 0;

                return (
                  <article
                    key={project.projectId}
                    className={`project-space-card ${isExpanded ? 'expanded' : ''}`}
                  >
                    <button
                      type="button"
                      className={`project-space-row ${isExpanded ? 'selected' : ''}`}
                      onClick={() =>
                        setSelectedProjectId((prev) => (prev === project.projectId ? null : project.projectId))
                      }
                      aria-expanded={isExpanded}
                      data-testid={`project-space-row-${project.projectId}`}
                    >
                      <span className="project-space-chevron" aria-hidden="true">
                        {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      </span>

                      <span className="project-space-kind-icon" aria-hidden="true">
                        {renderProjectSpaceIcon(spaceKind, project.protection)}
                      </span>

                      <div className="project-space-row-identity">
                        <div className="project-space-row-title-line">
                          <span className="project-space-row-name">{displayName}</span>
                          {spaceKind === 'ephemeral' && (
                            <span className="project-space-badge ephemeral">
                              {t('projectSpace.spaceKind.ephemeral')}
                            </span>
                          )}
                          {project.protection === 'partial' && (
                            <span className="project-space-badge partial" data-testid="project-space-partial-badge">
                              {t('projectSpace.protection.partial')}
                            </span>
                          )}
                          {project.protection === 'full' && (
                            <span className="project-space-badge protected" data-testid="project-space-full-badge">
                              {t('projectSpace.protection.full')}
                            </span>
                          )}
                        </div>
                        {project.workspacePath && (
                          <div className="project-space-row-path mono-path" title={project.workspacePath}>
                            {abbreviatePath(project.workspacePath, platform)}
                          </div>
                        )}
                      </div>

                      <div className="project-space-row-composition">
                        {visibleLogos.length > 0 && (
                          <div className="project-space-client-stack" aria-hidden="true">
                            {visibleLogos.map((cid) => (
                              <span key={cid} className="project-space-client-dot">
                                <ClientLogo clientId={cid} effectiveTheme={effectiveTheme} size={15} />
                              </span>
                            ))}
                            {extraLogos > 0 && (
                              <span className="project-space-client-more mono-num">+{extraLogos}</span>
                            )}
                          </div>
                        )}
                        <div className="project-space-row-counts">
                          {wtCount > 0 && (
                            <span className="project-space-count-chip worktree mono-num">
                              {t('projectSpace.meta.worktrees', { count: wtCount })}
                            </span>
                          )}
                          {sessCount > 0 && (
                            <span className="project-space-count-chip mono-num">
                              {t('projectSpace.meta.sessions', { count: sessCount })}
                            </span>
                          )}
                          {taskCount > 0 && (
                            <span className="project-space-count-chip mono-num">
                              {t('projectSpace.meta.taskWorkspaces', { count: taskCount })}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="project-space-row-usage">
                        <div className="project-space-row-usage-nums">
                          <span className="project-space-row-size mono-num">
                            {formatBytes(project.identifiedBytes)}
                          </span>
                          {project.recommendedBytes > 0 && (
                            <span className="project-space-badge recommended mono-num">
                              {t('projectSpace.recommendedLabel')} {formatBytes(project.recommendedBytes)}
                            </span>
                          )}
                        </div>
                        <div className="project-space-meter" aria-hidden="true">
                          <span
                            className="project-space-meter-fill"
                            style={{ '--meter-pct': `${meterPct}%` } as CSSProperties}
                          />
                        </div>
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="project-space-drawer" data-testid="project-space-detail">
                        <div className="project-space-drawer-bar">
                          <div className="project-space-drawer-info">
                            {project.workspacePath && (
                              <div className="project-space-drawer-path mono-path">{project.workspacePath}</div>
                            )}
                            <div className="project-space-detail-stats">
                              <span className="project-space-stat-chip">
                                <span>{t('projectSpace.identifiedLabel')}</span>
                                <strong className="mono-num" data-testid="project-space-identified-bytes">
                                  {formatBytes(project.identifiedBytes)}
                                </strong>
                              </span>
                              <span className="project-space-stat-chip">
                                <span>{t('projectSpace.recommendedLabel')}</span>
                                <strong className="mono-num" data-testid="project-space-recommended-bytes">
                                  {formatBytes(project.recommendedBytes)}
                                </strong>
                              </span>
                            </div>
                          </div>

                          <div className="project-space-drawer-actions">
                            {project.workspacePath && (
                              <button
                                type="button"
                                className="toolbar-btn"
                                disabled={isBusy}
                                onClick={() =>
                                  void onToggleProtection(project.projectId, !project.isProjectProtected)
                                }
                                data-testid="project-space-toggle-protection-btn"
                              >
                                {project.isProjectProtected ? <LockOpen size={13} /> : <Lock size={13} />}
                                <span>
                                  {project.isProjectProtected
                                    ? t('projectSpace.unprotect')
                                    : t('projectSpace.protect')}
                                </span>
                              </button>
                            )}
                          </div>
                        </div>

                        {project.isProjectProtected ? (
                          <div className="project-space-notice" data-testid="project-space-protection-banner">
                            <Lock size={13} style={{ flexShrink: 0 }} />
                            <span>{t('projectSpace.banner.projectProtected')}</span>
                          </div>
                        ) : project.protection === 'partial' ? (
                          <div className="project-space-notice partial" data-testid="project-space-protection-banner">
                            <ShieldAlert size={13} style={{ flexShrink: 0 }} />
                            <span>{t('projectSpace.banner.partial')}</span>
                          </div>
                        ) : project.protection === 'full' ? (
                          <div className="project-space-notice" data-testid="project-space-protection-banner">
                            <Lock size={13} style={{ flexShrink: 0 }} />
                            <span>{t('projectSpace.banner.workspaceProtected')}</span>
                          </div>
                        ) : null}

                        {groupedItems.length > 1 && (
                          <div className="project-space-drawer-tabs">
                            <button
                              type="button"
                              className={`project-space-filter-pill compact ${detailKindFilter === 'all' ? 'active' : ''}`}
                              onClick={() => setDetailKindFilter('all')}
                            >
                              <span>{t('projectSpace.detail.allKinds')}</span>
                              <span className="project-space-filter-count mono-num">{items.length}</span>
                            </button>
                            {groupedItems.map((section) => (
                              <button
                                key={section.kind}
                                type="button"
                                className={`project-space-filter-pill compact ${detailKindFilter === section.kind ? 'active' : ''}`}
                                onClick={() => setDetailKindFilter(section.kind)}
                              >
                                <span>{kindHeading(section.kind)}</span>
                                <span className="project-space-filter-count mono-num">{section.items.length}</span>
                              </button>
                            ))}
                          </div>
                        )}

                        {loadingItems ? (
                          <div className="project-space-drawer-empty">
                            <p>{t('projectSpace.loadingItems')}</p>
                          </div>
                        ) : visibleGroupedItems.length === 0 ? (
                          <div className="project-space-drawer-empty">
                            <p>{t('projectSpace.empty.projectItems')}</p>
                          </div>
                        ) : (
                          <div className="project-space-sections">
                            {visibleGroupedItems.map((section) => {
                              const selectableSessions =
                                section.kind === 'session'
                                  ? section.items.filter(
                                      (entry) =>
                                        entry.bulkSelectable &&
                                        !entry.hardProtectionReason &&
                                        entry.recommendation !== 'notRecommended'
                                    )
                                  : [];
                              const allSessionsSelected =
                                selectableSessions.length > 0 &&
                                selectableSessions.every((entry) => entry.selected);
                              return (
                              <div key={section.kind} data-testid={`project-space-section-${section.kind}`}>
                                <div className="project-space-section-head">
                                  <div className="project-space-section-head-left">
                                    <span>{kindHeading(section.kind)}</span>
                                    {section.kind === 'session' &&
                                      onToggleSessionBatch &&
                                      selectableSessions.length > 0 && (
                                        <button
                                          type="button"
                                          className="project-space-section-action"
                                          disabled={isBusy}
                                          onClick={() =>
                                            handleToggleSessionsOptimistic(section.items, !allSessionsSelected)
                                          }
                                          data-testid="project-space-sessions-select-all"
                                        >
                                          {allSessionsSelected
                                            ? t('projectSpace.sessions.deselectAll')
                                            : t('projectSpace.sessions.selectAll')}
                                        </button>
                                      )}
                                  </div>
                                  <span className="mono-num">{section.items.length}</span>
                                </div>
                                <div className="project-space-items">
                                  {section.items.map((item) => {
                                    const localized = localizeItem(item, translator);
                                    const isLocked = Boolean(item.hardProtectionReason);
                                    const wtStatus = item.isWorktree ? classifyWorktreeStatus(item) : null;
                                    const clientLabel = localizeClientNameWithT(item.clientId, item.clientName, t, locale);
                                    return (
                                      <div
                                        key={item.id}
                                        className={`project-space-item ${isLocked ? 'protected' : ''}`}
                                        data-testid={`project-space-item-${item.id}`}
                                      >
                                        <input
                                          type="checkbox"
                                          checked={item.selected}
                                          disabled={isLocked || isBusy}
                                          onChange={() => handleToggleItemOptimistic(item, project.projectId)}
                                          aria-label={localized.preferredTitle}
                                          style={{ marginTop: 3 }}
                                        />

                                        <span className="project-space-item-client-icon" aria-hidden="true">
                                          {item.clientId === '_generic-worktrees' ? (
                                            <GitBranch size={15} style={{ color: 'var(--cat-sessions)' }} />
                                          ) : (
                                            <ClientLogo
                                              clientId={item.clientId}
                                              effectiveTheme={effectiveTheme}
                                              size={16}
                                            />
                                          )}
                                        </span>

                                        <div className="project-space-item-main">
                                          <div className="project-space-item-head">
                                            <button
                                              type="button"
                                              className="project-space-item-title"
                                              onClick={() => onInspectFullTitle(item)}
                                              title={localized.preferredTitle}
                                            >
                                              {localized.preferredTitle}
                                            </button>
                                            <span className="project-space-badge neutral">{clientLabel}</span>
                                            {wtStatus ? (
                                              <span
                                                className={`project-space-badge ${
                                                  wtStatus === 'protected'
                                                    ? 'protected'
                                                    : wtStatus === 'clean'
                                                      ? 'recommended'
                                                      : 'partial'
                                                }`}
                                              >
                                                {worktreeStatusLabel(wtStatus)}
                                              </span>
                                            ) : (
                                              <span
                                                className={`project-space-badge ${
                                                  item.recommendation === 'recommended'
                                                    ? 'recommended'
                                                    : item.recommendation === 'notRecommended'
                                                      ? 'protected'
                                                      : 'partial'
                                                }`}
                                              >
                                                {recommendationDisplayName(item.recommendation, locale)}
                                              </span>
                                            )}
                                          </div>

                                          <div className="project-space-row-path mono-path" title={item.path}>
                                            {abbreviatePath(item.path, platform)}
                                          </div>

                                          {(localized.hardProtectionReason || localized.safetyNote) && (
                                            <div className="project-space-item-note">
                                              {localized.hardProtectionReason ?? localized.safetyNote}
                                            </div>
                                          )}
                                        </div>

                                        <div className="project-space-item-aside">
                                          <span className="mono-num" style={{ fontSize: 12.5, fontWeight: 600 }}>
                                            {formatBytes(item.sizeBytes)}
                                          </span>
                                          <button
                                            type="button"
                                            className="row-action-btn"
                                            onClick={() => onRevealItem(item)}
                                            aria-label={revealActionTitle(platform, locale)}
                                            title={revealActionTitle(platform, locale)}
                                          >
                                            <FolderOpen size={14} />
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                              );
                            })}

                            {items.length < totalItems && (
                              <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}>
                                <button
                                  type="button"
                                  className="toolbar-btn"
                                  disabled={loadingMore}
                                  onClick={() => void handleLoadMore()}
                                >
                                  {t('projectSpace.loadMore')} ({items.length} / {totalItems})
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}

              {visibleProjects.length < filteredProjects.length && (
                <div className="project-space-load-more-projects">
                  <button
                    type="button"
                    className="toolbar-btn"
                    onClick={() => setVisibleCount((prev) => prev + INITIAL_VISIBLE_PROJECTS)}
                  >
                    {t('projectSpace.loadMore')} ({visibleProjects.length} / {filteredProjects.length})
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
