import { useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Lock,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ClientLogo } from '../components/ClientLogo';
import { useI18n } from '../i18n';
import { abbreviatePath, formatBytes, formatShortDateTime, revealActionTitle } from '../lib/format';
import { ScanNotFoundError, type CoreClient } from '../rpc/client';
import type { CleanableItemDTO, PlatformKind, RepoRootDTO } from '../rpc/types';

export type WorktreeGroupMode = 'client' | 'repo';
export type WorktreeStatusFilter = 'all' | 'clean' | 'attention';
export type WorktreeStatusKind = 'clean' | 'dirty' | 'unmerged' | 'dirtyAndUnmerged' | 'unknown' | 'protected';

function observeNonEmptyRect(
  instance: Virtualizer<HTMLDivElement, Element>,
  cb: (rect: { width: number; height: number }) => void
): (() => void) | void {
  const el = instance.scrollElement;
  if (!el) return;
  const emit = () => {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      cb({ width: rect.width, height: rect.height });
    }
  };
  emit();
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(emit);
  observer.observe(el);
  return () => observer.disconnect();
}

export function classifyWorktreeStatus(item: CleanableItemDTO): WorktreeStatusKind {
  if (item.hardProtectionReason) return 'protected';
  switch (item.safetyNoteMessage?.key) {
    case 'core.workspace.uncommittedChanges':
    case 'core.workspace.repoUncommittedChanges':
      return 'dirty';
    case 'core.workspace.unmergedCommits':
    case 'core.workspace.repoUnmergedCommits':
      return 'unmerged';
    case 'core.workspace.dirtyAndUnmerged':
    case 'core.workspace.repoDirtyAndUnmerged':
      return 'dirtyAndUnmerged';
    case 'core.workspace.repoStatusUnknown':
      return 'unknown';
    default:
      return 'clean';
  }
}

export interface WorktreesCache {
  scanKey: string;
  selectionRevision: number;
  items: CleanableItemDTO[];
}

interface WorktreesViewProps {
  visible: boolean;
  core: CoreClient;
  scanId: string | null;
  reportRevision: number;
  selectionRevision: number;
  isScanning: boolean;
  isCleaning: boolean;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  cacheRef?: { current: WorktreesCache | null };
  repoRoots: RepoRootDTO[];
  repoRootStatuses: Record<string, boolean>;
  onAddRepoRoot: (path: string) => Promise<void>;
  onRemoveRepoRoot: (id: string) => Promise<void>;
  onPickDirectory: (title: string) => Promise<string | null>;
  onToggleItem: (item: CleanableItemDTO) => void;
  onRevealItem: (item: CleanableItemDTO) => void;
  onStartScan: () => void;
  onBackToProjectSpace?: () => void;
  onScanNotFound: (error: ScanNotFoundError) => void;
}

type FlatRow =
  | {
      kind: 'group';
      key: string;
      title: string;
      clientId?: string;
      count: number;
      sizeBytes: number;
    }
  | {
      kind: 'item';
      key: string;
      item: CleanableItemDTO;
      status: WorktreeStatusKind;
    };

export function WorktreesView({
  visible,
  core,
  scanId,
  reportRevision,
  selectionRevision,
  isScanning,
  isCleaning,
  platform,
  effectiveTheme,
  cacheRef,
  repoRoots,
  repoRootStatuses,
  onAddRepoRoot,
  onRemoveRepoRoot,
  onPickDirectory,
  onToggleItem,
  onRevealItem,
  onStartScan,
  onBackToProjectSpace,
  onScanNotFound,
}: WorktreesViewProps) {
  const { t, locale, localizeClientName, localizeError, localizeItem } = useI18n();
  const currentScanKey = scanId ? `${scanId}:${reportRevision}` : null;
  const cachedForCurrentScan =
    currentScanKey && cacheRef?.current?.scanKey === currentScanKey ? cacheRef.current : null;

  const [items, setItems] = useState<CleanableItemDTO[]>(() => cachedForCurrentScan?.items ?? []);
  const [loading, setLoading] = useState(
    () => Boolean(visible && currentScanKey && !cachedForCurrentScan)
  );
  const [groupMode, setGroupMode] = useState<WorktreeGroupMode>('client');
  const [statusFilter, setStatusFilter] = useState<WorktreeStatusFilter>('all');
  const [clientFilter, setClientFilter] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const popoverAnchorRef = useRef<HTMLDivElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!visible || !scanId || !currentScanKey) {
      if (!scanId) {
        setItems([]);
        setLoading(false);
      }
      return;
    }
    if (
      cacheRef?.current?.scanKey === currentScanKey &&
      cacheRef.current.selectionRevision === selectionRevision
    ) {
      setItems(cacheRef.current.items);
      setLoading(false);
      return;
    }
    let cancelled = false;
    if (cacheRef?.current?.scanKey !== currentScanKey) {
      setLoading(true);
    }
    void (async () => {
      try {
        const collected: CleanableItemDTO[] = [];
        let offset = 0;
        const pageSize = 200;
        while (!cancelled) {
          const res = await core.queryItems({
            scanId,
            scope: { kind: 'worktrees' },
            sort: 'sizeDesc',
            offset,
            limit: pageSize,
          });
          if (cancelled) return;
          collected.push(...res.items);
          offset += res.items.length;
          if (res.items.length < pageSize || offset >= res.total) break;
        }
        if (!cancelled) {
          if (cacheRef) {
            cacheRef.current = {
              scanKey: currentScanKey,
              selectionRevision,
              items: collected,
            };
          }
          setItems(collected);
        }
      } catch (err) {
        if (!cancelled && err instanceof ScanNotFoundError) {
          onScanNotFound(err);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cacheRef, core, currentScanKey, onScanNotFound, scanId, selectionRevision, visible]);

  useEffect(() => {
    if (!foldersOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (popoverAnchorRef.current && target && !popoverAnchorRef.current.contains(target)) {
        setFoldersOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFoldersOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [foldersOpen]);

  const totalBytes = useMemo(() => items.reduce((sum, item) => sum + item.sizeBytes, 0), [items]);

  const clientChips = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number; sizeBytes: number }>();
    for (const item of items) {
      const existing = map.get(item.clientId);
      if (existing) {
        existing.count += 1;
        existing.sizeBytes += item.sizeBytes;
      } else {
        map.set(item.clientId, {
          id: item.clientId,
          name: localizeClientName(item.clientId, item.clientName),
          count: 1,
          sizeBytes: item.sizeBytes,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name));
  }, [items, localizeClientName]);

  useEffect(() => {
    if (clientFilter && !clientChips.some((chip) => chip.id === clientFilter)) {
      setClientFilter(null);
    }
  }, [clientChips, clientFilter]);

  const filteredItems = useMemo(() => {
    const query = search.trim().toLowerCase();
    return items.filter((item) => {
      if (clientFilter && item.clientId !== clientFilter) return false;
      const status = classifyWorktreeStatus(item);
      if (statusFilter === 'clean' && status !== 'clean') return false;
      if (statusFilter === 'attention' && status === 'clean') return false;
      if (query) {
        const haystack = [
          item.fileName,
          item.displayName,
          item.sessionProjectName ?? '',
          item.path,
          localizeClientName(item.clientId, item.clientName),
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }, [clientFilter, items, localizeClientName, search, statusFilter]);

  const rows = useMemo<FlatRow[]>(() => {
    const groups = new Map<
      string,
      { title: string; clientId?: string; sizeBytes: number; entries: CleanableItemDTO[] }
    >();
    for (const item of filteredItems) {
      const isClientGroup = groupMode === 'client';
      const key = isClientGroup ? item.clientId : item.sessionProjectName || '__unknown__';
      const title = isClientGroup
        ? localizeClientName(item.clientId, item.clientName)
        : item.sessionProjectName || t('worktrees.repoUnknown');
      const existing = groups.get(key);
      if (existing) {
        existing.sizeBytes += item.sizeBytes;
        existing.entries.push(item);
      } else {
        groups.set(key, {
          title,
          clientId: isClientGroup ? item.clientId : undefined,
          sizeBytes: item.sizeBytes,
          entries: [item],
        });
      }
    }
    const sortedGroups = Array.from(groups.entries()).sort(
      (a, b) => b[1].sizeBytes - a[1].sizeBytes || a[1].title.localeCompare(b[1].title)
    );
    const flattened: FlatRow[] = [];
    for (const [key, group] of sortedGroups) {
      flattened.push({
        kind: 'group',
        key: `group:${groupMode}:${key}`,
        title: group.title,
        clientId: group.clientId,
        count: group.entries.length,
        sizeBytes: group.sizeBytes,
      });
      for (const item of group.entries) {
        flattened.push({
          kind: 'item',
          key: `item:${item.id}`,
          item,
          status: classifyWorktreeStatus(item),
        });
      }
    }
    return flattened;
  }, [filteredItems, groupMode, localizeClientName, t]);

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: (index) => (rows[index]?.kind === 'group' ? 40 : 64),
    overscan: 8,
    initialRect: { width: 760, height: 520 },
    observeElementRect: observeNonEmptyRect,
  });

  if (!visible) return null;

  const handleAddFolderClick = async () => {
    setFolderError(null);
    setFolderBusy(true);
    try {
      const picked = await onPickDirectory(t('worktrees.scanFolders.pickTitle'));
      if (!picked) return;
      await onAddRepoRoot(picked);
    } catch (err) {
      setFolderError(localizeError(err));
    } finally {
      setFolderBusy(false);
    }
  };

  const handleRemoveFolderClick = async (id: string) => {
    setFolderError(null);
    setFolderBusy(true);
    try {
      await onRemoveRepoRoot(id);
    } catch (err) {
      setFolderError(localizeError(err));
    } finally {
      setFolderBusy(false);
    }
  };

  const statusLabel = (status: WorktreeStatusKind): string => {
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
  };

  const hasActiveFilters = clientFilter !== null || statusFilter !== 'all' || search.trim().length > 0;
  const showPreScan = !scanId && !isScanning;
  const showScanning = isScanning;
  const showEmptyFound = !showPreScan && !showScanning && !loading && items.length === 0;
  const showNoMatches = !showPreScan && !showScanning && !loading && items.length > 0 && filteredItems.length === 0;

  return (
    <section className="worktrees-view" data-testid="worktrees-view">
      <header className="worktrees-header">
        <div className="worktrees-title-group">
          <div className="worktrees-title-icon" aria-hidden="true">
            <GitBranch size={18} />
          </div>
          <h1 className="worktrees-title">{t('worktrees.title')}</h1>
          {scanId && (
            <span className="worktrees-summary-pill mono-num" data-testid="worktrees-summary-pill">
              {t('worktrees.countBadge', { count: items.length })} · {formatBytes(totalBytes)}
            </span>
          )}
        </div>

        <div className="worktrees-header-actions" ref={popoverAnchorRef}>
          {onBackToProjectSpace && (
            <button
              type="button"
              className="toolbar-btn"
              onClick={onBackToProjectSpace}
              data-testid="worktrees-back-to-project-space-btn"
            >
              <ArrowLeft size={14} />
              <span>{t('worktrees.backToProjectSpace')}</span>
            </button>
          )}
          <button
            type="button"
            className={`toolbar-btn worktrees-folders-btn ${foldersOpen ? 'active' : ''}`}
            onClick={() => {
              setFolderError(null);
              setFoldersOpen((open) => !open);
            }}
            data-testid="worktrees-scan-folders-btn"
            aria-expanded={foldersOpen}
          >
            <FolderPlus size={14} />
            <span>{t('worktrees.scanFolders.button')}</span>
            {repoRoots.length > 0 && (
              <span className="worktrees-folders-count mono-num">{repoRoots.length}</span>
            )}
          </button>

          {foldersOpen && (
            <div className="worktrees-folders-popover" role="dialog" data-testid="worktrees-scan-folders-popover">
              <div className="worktrees-popover-head">
                <span className="worktrees-popover-title">{t('worktrees.scanFolders.title')}</span>
                <button
                  type="button"
                  className="toolbar-btn worktrees-popover-add"
                  onClick={() => void handleAddFolderClick()}
                  disabled={folderBusy || isScanning || isCleaning}
                  data-testid="worktrees-add-folder-btn"
                >
                  <Plus size={13} />
                  <span>{t('worktrees.scanFolders.add')}</span>
                </button>
              </div>

              {folderError && (
                <div className="worktrees-popover-error" role="alert" data-testid="worktrees-folder-error">
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  <span>{folderError}</span>
                </div>
              )}

              {repoRoots.length === 0 ? (
                <div className="worktrees-popover-empty">{t('worktrees.scanFolders.empty')}</div>
              ) : (
                <div className="worktrees-popover-list">
                  {repoRoots.map((root) => {
                    const missing = repoRootStatuses[root.id] === false;
                    return (
                      <div key={root.id} className="worktrees-popover-item" data-testid={`repo-root-${root.id}`}>
                        <Folder size={14} style={{ color: 'var(--cat-sessions)', flexShrink: 0 }} />
                        <div className="worktrees-popover-item-text">
                          <div className="worktrees-popover-item-name">
                            <span>{root.displayName}</span>
                            {missing && (
                              <span className="worktrees-missing-tag">{t('worktrees.scanFolders.missing')}</span>
                            )}
                          </div>
                          <div className="worktrees-popover-item-path mono-path" title={root.path}>
                            {abbreviatePath(root.path, platform)}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="row-action-btn"
                          onClick={() => void handleRemoveFolderClick(root.id)}
                          disabled={folderBusy || isScanning || isCleaning}
                          aria-label={t('worktrees.scanFolders.removeAria', { name: root.displayName })}
                          data-testid={`remove-repo-root-${root.id}`}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {scanId && items.length > 0 && (
        <div className="worktrees-controls">
          <div className="worktrees-client-strip" role="tablist" aria-label={t('worktrees.groupBy.client')}>
            <button
              type="button"
              className={`worktrees-client-chip ${clientFilter === null ? 'active' : ''}`}
              onClick={() => setClientFilter(null)}
              data-testid="worktrees-client-all"
            >
              <span>{t('worktrees.clientFilterAll')}</span>
              <span className="worktrees-chip-meta mono-num">{items.length}</span>
            </button>
            {clientChips.map((chip) => (
              <button
                key={chip.id}
                type="button"
                className={`worktrees-client-chip ${clientFilter === chip.id ? 'active' : ''}`}
                onClick={() => setClientFilter((current) => (current === chip.id ? null : chip.id))}
                data-testid={`worktrees-client-chip-${chip.id}`}
              >
                <ClientLogo clientId={chip.id} effectiveTheme={effectiveTheme} size={15} />
                <span>{chip.name}</span>
                <span className="worktrees-chip-meta mono-num">
                  {chip.count} · {formatBytes(chip.sizeBytes)}
                </span>
              </button>
            ))}
          </div>

          <div className="worktrees-filter-row">
            <label className="worktrees-search-box">
              <Search size={13} className="worktrees-search-icon" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('worktrees.searchPlaceholder')}
                aria-label={t('worktrees.searchPlaceholder')}
                data-testid="worktrees-search-input"
              />
            </label>

            <div className="worktrees-segmented" role="group" aria-label={t('worktrees.groupBy.client')}>
              <button
                type="button"
                className={`worktrees-seg-btn ${groupMode === 'client' ? 'active' : ''}`}
                onClick={() => setGroupMode('client')}
                data-testid="worktrees-group-client"
              >
                {t('worktrees.groupBy.client')}
              </button>
              <button
                type="button"
                className={`worktrees-seg-btn ${groupMode === 'repo' ? 'active' : ''}`}
                onClick={() => setGroupMode('repo')}
                data-testid="worktrees-group-repo"
              >
                {t('worktrees.groupBy.repo')}
              </button>
            </div>

            <div className="worktrees-segmented" role="group" aria-label={t('worktrees.filter.all')}>
              <button
                type="button"
                className={`worktrees-seg-btn ${statusFilter === 'all' ? 'active' : ''}`}
                onClick={() => setStatusFilter('all')}
                data-testid="worktrees-status-all"
              >
                {t('worktrees.filter.all')}
              </button>
              <button
                type="button"
                className={`worktrees-seg-btn ${statusFilter === 'clean' ? 'active' : ''}`}
                onClick={() => setStatusFilter('clean')}
                data-testid="worktrees-status-clean"
              >
                {t('worktrees.filter.clean')}
              </button>
              <button
                type="button"
                className={`worktrees-seg-btn ${statusFilter === 'attention' ? 'active' : ''}`}
                onClick={() => setStatusFilter('attention')}
                data-testid="worktrees-status-attention"
              >
                {t('worktrees.filter.attention')}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="worktrees-body">
        {showPreScan ? (
          <div className="worktrees-empty-card" data-testid="worktrees-empty-prescan">
            <GitBranch size={28} style={{ color: 'var(--cat-sessions)' }} />
            <div className="worktrees-empty-title">{t('worktrees.empty.preScan')}</div>
            <button type="button" className="btn-glow-primary" onClick={onStartScan}>
              <Sparkles size={14} />
              <span>{t('worktrees.action.startScan')}</span>
            </button>
          </div>
        ) : showScanning ? (
          <div className="worktrees-empty-card" data-testid="worktrees-scanning">
            <GitBranch size={26} style={{ color: 'var(--cat-sessions)' }} />
            <div className="worktrees-empty-title">{t('worktrees.empty.scanning')}</div>
          </div>
        ) : showEmptyFound ? (
          <div className="worktrees-empty-card" data-testid="worktrees-empty-none">
            <GitBranch size={28} style={{ color: 'var(--text-tertiary)' }} />
            <div className="worktrees-empty-title">{t('worktrees.empty.noneFound')}</div>
            <button
              type="button"
              className="toolbar-btn"
              onClick={() => setFoldersOpen(true)}
              data-testid="worktrees-empty-add-folder"
            >
              <FolderPlus size={14} />
              <span>{t('worktrees.action.addFolder')}</span>
            </button>
          </div>
        ) : showNoMatches ? (
          <div className="worktrees-empty-card" data-testid="worktrees-empty-nomatch">
            <Search size={24} style={{ color: 'var(--text-tertiary)' }} />
            <div className="worktrees-empty-title">{t('worktrees.empty.noMatches')}</div>
            {hasActiveFilters && (
              <button
                type="button"
                className="toolbar-btn"
                onClick={() => {
                  setClientFilter(null);
                  setStatusFilter('all');
                  setSearch('');
                }}
              >
                {t('worktrees.empty.resetFilters')}
              </button>
            )}
          </div>
        ) : (
          <div ref={listScrollRef} className="worktrees-list-scroll" data-testid="worktrees-list">
            <div
              style={{
                height: `${rowVirtualizer.getTotalSize()}px`,
                width: '100%',
                position: 'relative',
              }}
            >
              {rowVirtualizer.getVirtualItems().map((vRow) => {
                const row = rows[vRow.index];
                if (!row) return null;
                return (
                  <div
                    key={row.key}
                    data-index={vRow.index}
                    ref={rowVirtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      paddingBottom: row.kind === 'item' ? 6 : 0,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    {row.kind === 'group' ? (
                      <div className="worktrees-group-header" data-testid={`worktrees-group-header-${row.key}`}>
                        {row.clientId ? (
                          <ClientLogo clientId={row.clientId} effectiveTheme={effectiveTheme} size={16} />
                        ) : (
                          <Folder size={15} style={{ color: 'var(--cat-sessions)', flexShrink: 0 }} />
                        )}
                        <span className="worktrees-group-title">{row.title}</span>
                        <span className="worktrees-group-meta mono-num">
                          {t('worktrees.countBadge', { count: row.count })} · {formatBytes(row.sizeBytes)}
                        </span>
                      </div>
                    ) : (
                      <div
                        className={`worktrees-row ${row.item.selected ? 'selected' : ''} ${row.status === 'protected' ? 'protected' : ''}`}
                        data-testid={`worktree-row-${row.item.id}`}
                      >
                        <button
                          type="button"
                          className={`check-btn ${row.item.selected ? 'checked' : ''}`}
                          disabled={Boolean(row.item.hardProtectionReason) || isCleaning || isScanning}
                          onClick={() => onToggleItem(row.item)}
                          aria-pressed={row.item.selected}
                          aria-label={row.item.fileName}
                          data-testid={`worktree-check-${row.item.id}`}
                        >
                          {row.item.hardProtectionReason ? (
                            <Lock size={11} />
                          ) : row.item.selected ? (
                            <Check size={12} strokeWidth={3} />
                          ) : null}
                        </button>

                        <div className="worktrees-row-main">
                          <div className="worktrees-row-top">
                            <span className="worktrees-row-name" title={row.item.fileName}>
                              {row.item.fileName}
                            </span>

                            {groupMode === 'client' ? (
                              row.item.sessionProjectName ? (
                                <span className="worktrees-tag worktrees-tag-repo">
                                  <Folder size={11} />
                                  <span>{row.item.sessionProjectName}</span>
                                </span>
                              ) : null
                            ) : (
                              <span className="worktrees-tag worktrees-tag-client">
                                <ClientLogo
                                  clientId={row.item.clientId}
                                  effectiveTheme={effectiveTheme}
                                  size={13}
                                />
                                <span>{localizeClientName(row.item.clientId, row.item.clientName)}</span>
                              </span>
                            )}

                            <span
                              className={`worktrees-tag ${
                                row.item.sourceBadgeKey === 'repoWorktree'
                                  ? 'worktrees-tag-inrepo'
                                  : 'worktrees-tag-central'
                              }`}
                            >
                              {row.item.sourceBadgeKey === 'repoWorktree'
                                ? t('worktrees.origin.inRepo')
                                : row.item.sourceBadgeKey === 'externalWorktree'
                                  ? t('worktrees.origin.external')
                                  : t('worktrees.origin.central')}
                            </span>

                            <span
                              className={`worktrees-status-pill status-${row.status}`}
                              title={row.status === 'protected' ? localizeItem(row.item).safetyNote : undefined}
                            >
                              {statusLabel(row.status)}
                            </span>
                          </div>

                          <div className="worktrees-row-sub">
                            <span className="worktrees-row-path mono-path" title={row.item.path}>
                              {abbreviatePath(row.item.path, platform)}
                            </span>
                            <span className="worktrees-row-date mono-num">
                              {formatShortDateTime(row.item.modifiedAt, locale)}
                            </span>
                          </div>
                        </div>

                        <div className="worktrees-row-right">
                          <span className="worktrees-row-size mono-num">{row.item.hardProtectionMessage?.key === 'core.workspace.protectedContents'
                            ? '—' : formatBytes(row.item.sizeBytes)}</span>
                          <button
                            type="button"
                            className="row-action-btn"
                            title={revealActionTitle(platform, locale)}
                            aria-label={revealActionTitle(platform, locale)}
                            onClick={() => onRevealItem(row.item)}
                            data-testid={`worktree-reveal-${row.item.id}`}
                          >
                            <FolderOpen size={14} />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
