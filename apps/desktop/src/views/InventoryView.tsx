import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertTriangle,
  Blocks,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FolderOpen,
  Info,
  Layers,
  Link2Off,
  Lock,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
} from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ClientLogo } from '../components/ClientLogo';
import { MiddleEllipsisPath } from '../components/MiddleEllipsisPath';
import { Presence } from '../components/Presence';
import { useI18n } from '../i18n';
import {
  localizeMCPStatus,
  localizeMCPStatusReason,
  localizeRejectedInventorySourceReason,
} from '../i18n/dtoLocalizers';
import {
  abbreviatePath,
  formatBytes,
  formatShortDateTime,
  revealActionTitle,
} from '../lib/format';
import {
  SHARED_SKILLS_LIBRARY_CLIENT_ID,
  type InventoryExecuteResponse,
  type InventoryListResponse,
  type InventoryPreviewResponse,
  type MCPServerDTO,
  type PlatformKind,
  type SkillDedupeGroupDTO,
  type SkillEntityDTO,
  type UnlinkedSkillMountDTO,
} from '../rpc/types';
import './InventoryView.css';

type InventoryTab = 'skills' | 'mcp';
type SkillStatusFilter = 'all' | 'mounted' | 'duplicates' | 'dangling' | 'depsMissing';
type McpStatusFilter = 'all' | 'suspect' | 'unknown';

const MAX_CLEANUP_BATCH = 200;

type InventoryRow =
  | { kind: 'entity'; entryId: string; entity: SkillEntityDTO; group?: SkillDedupeGroupDTO }
  | { kind: 'unlinked'; entryId: string; mount: UnlinkedSkillMountDTO };

export interface InventoryViewProps {
  visible: boolean;
  data: InventoryListResponse | null;
  loading: boolean;
  isCached?: boolean;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  clientDisplayNames?: Readonly<Record<string, string>>;
  onRefresh: () => void;
  onReveal: (entryId: string) => void;
  onCopyPath: (path: string) => void;
  onNotify?: (message: string) => void;
  onPreviewCleanup: (entryIds: string[]) => Promise<InventoryPreviewResponse | null>;
  onExecuteCleanup: (token: string) => Promise<InventoryExecuteResponse | null>;
}

export function InventoryView({
  visible,
  data,
  loading,
  isCached = false,
  platform,
  effectiveTheme,
  clientDisplayNames,
  onRefresh,
  onReveal,
  onCopyPath,
  onNotify,
  onPreviewCleanup,
  onExecuteCleanup,
}: InventoryViewProps) {
  const { locale, t, translator, localizeClientName } = useI18n();
  const displayClientName = useCallback(
    (clientId: string) => localizeClientName(clientId, clientDisplayNames?.[clientId] ?? clientId),
    [localizeClientName, clientDisplayNames]
  );
  const [activeTab, setActiveTab] = useState<InventoryTab>('skills');
  const [statusFilter, setStatusFilter] = useState<SkillStatusFilter>('all');
  const [mcpStatusFilter, setMcpStatusFilter] = useState<McpStatusFilter>('all');
  const [clientFilter, setClientFilter] = useState<string>('');
  const [clientMenuOpen, setClientMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [rejectedExpanded, setRejectedExpanded] = useState(false);
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  const [selectedMcpId, setSelectedMcpId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [cleanupPreview, setCleanupPreview] = useState<InventoryPreviewResponse | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupStale, setCleanupStale] = useState(false);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const clientFilterWrapRef = useRef<HTMLDivElement | null>(null);
  const clientTriggerRef = useRef<HTMLButtonElement | null>(null);
  const clientOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const entities = data?.skillEntities ?? [];
  const unlinkedMounts = data?.unlinkedMounts ?? [];
  const groups = data?.groups ?? [];
  const rejectedSources = data?.rejectedSources ?? [];
  const mcpServers = data?.mcpServers ?? [];

  const removableIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of groups) {
      for (const id of group.removableEntityIds) ids.add(id);
    }
    for (const mount of unlinkedMounts) {
      if (mount.kind === 'dangling' && mount.removable) ids.add(mount.entryId);
    }
    return ids;
  }, [groups, unlinkedMounts]);

  const removableBytesById = useMemo(() => {
    const map = new Map<string, number>();
    for (const entity of entities) map.set(entity.entryId, entity.reclaimableBytes);
    return map;
  }, [entities]);

  const checkedBytes = useMemo(
    () => Array.from(checkedIds).reduce((sum, id) => sum + (removableBytesById.get(id) ?? 0), 0),
    [checkedIds, removableBytesById],
  );

  useEffect(() => {
    setCheckedIds(new Set());
    setCleanupPreview(null);
    setCleanupStale(false);
  }, [data?.revision, data?.generatedAt, isCached]);

  const cleanupControlsDisabled = loading || isCached || cleanupBusy;

  const toggleChecked = (id: string) => {
    if (cleanupControlsDisabled) return;
    if (!checkedIds.has(id) && checkedIds.size >= MAX_CLEANUP_BATCH) {
      onNotify?.(t('inventory.cleanup.batchLimitHint', { limit: MAX_CLEANUP_BATCH }));
      return;
    }
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_CLEANUP_BATCH) next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (cleanupControlsDisabled) return;
    const maxSelectable = Math.min(removableIds.size, MAX_CLEANUP_BATCH);
    if (checkedIds.size >= maxSelectable) {
      setCheckedIds(new Set());
      return;
    }
    const allRemovable = Array.from(removableIds);
    if (allRemovable.length > MAX_CLEANUP_BATCH) {
      onNotify?.(t('inventory.cleanup.batchLimitHint', { limit: MAX_CLEANUP_BATCH }));
    }
    setCheckedIds(new Set(allRemovable.slice(0, MAX_CLEANUP_BATCH)));
  };

  const handleSubmitCleanup = async () => {
    setCleanupBusy(true);
    setCleanupStale(false);
    try {
      const res = await onPreviewCleanup(Array.from(checkedIds).sort());
      if (res) setCleanupPreview(res);
      else setCleanupStale(true);
    } catch {
      // Non-stale errors are routed to the global error handler by App.tsx.
    } finally {
      setCleanupBusy(false);
    }
  };

  const handleConfirmCleanup = async () => {
    if (!cleanupPreview) return;
    setCleanupBusy(true);
    try {
      const res = await onExecuteCleanup(cleanupPreview.token);
      setCleanupPreview(null);
      if (res) {
        setCheckedIds(new Set());
        const skipped = res.result.skippedProtectedItems;
        const failed = res.result.failedItems;
        if (skipped.length > 0 || failed.length > 0) {
          const title = t('inventory.cleanup.outcomeTitle', {
            trashed: res.result.trashedCount,
            skipped: skipped.length,
            failed: failed.length,
          });
          const first = skipped[0] ?? failed[0];
          const detail = first
            ? translator.resolveLocalizedMessage(first.reasonMessage, first.reason)
            : '';
          onNotify?.(detail ? `${title} · ${detail}` : title);
        }
        onRefresh();
      } else {
        setCleanupStale(true);
      }
    } catch {
      setCleanupPreview(null);
      // Non-stale errors are routed to the global error handler by App.tsx.
    } finally {
      setCleanupBusy(false);
    }
  };

  const entityById = useMemo(() => {
    const map = new Map<string, SkillEntityDTO>();
    for (const entity of entities) {
      map.set(entity.entryId, entity);
    }
    return map;
  }, [entities]);

  const groupByEntityId = useMemo(() => {
    const map = new Map<string, SkillDedupeGroupDTO>();
    for (const group of groups) {
      for (const id of group.entityIds) {
        map.set(id, group);
      }
    }
    return map;
  }, [groups]);

  const availableClients = useMemo(() => {
    const ids = new Set<string>();
    for (const entity of entities) {
      ids.add(entity.clientId);
      for (const mount of entity.mounts) {
        ids.add(mount.clientId);
      }
    }
    for (const mount of unlinkedMounts) {
      ids.add(mount.clientId);
    }
    for (const server of mcpServers) {
      ids.add(server.clientId);
    }
    return Array.from(ids).sort((a, b) => {
      if (a === SHARED_SKILLS_LIBRARY_CLIENT_ID) return -1;
      if (b === SHARED_SKILLS_LIBRARY_CLIENT_ID) return 1;
      return a.localeCompare(b);
    });
  }, [entities, unlinkedMounts, mcpServers]);

  const summaryStats = useMemo(() => {
    const totalMounts = entities.reduce((sum, e) => sum + e.mounts.length, 0);
    const duplicateGroups = groups.filter((g) => g.kind === 'duplicateCopies').length;
    const reclaimableBytes = groups.reduce((sum, g) => sum + Math.max(0, g.reclaimableBytes), 0);
    const depsMissingCount = entities.filter((e) => e.depsMissing.length > 0).length;
    const mcpSuspectCount = mcpServers.filter((s) => s.status === 'broken' || s.status === 'warn').length;
    return {
      skillsCount: entities.length,
      mountsCount: totalMounts,
      duplicateGroups,
      unlinkedCount: unlinkedMounts.length,
      depsMissingCount,
      mcpSuspectCount,
      reclaimableBytes,
    };
  }, [entities, groups, unlinkedMounts.length, mcpServers]);

  const filteredMcpServers = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return mcpServers.filter((server) => {
      if (mcpStatusFilter === 'suspect' && server.status !== 'broken' && server.status !== 'warn') {
        return false;
      }
      if (mcpStatusFilter === 'unknown' && server.status !== 'unknown') {
        return false;
      }
      if (clientFilter && server.clientId !== clientFilter) {
        return false;
      }
      if (query) {
        const localizedOwner = displayClientName(server.clientId);
        const haystack = [
          server.name,
          server.command ?? '',
          server.url ?? '',
          server.args.join(' '),
          server.clientId,
          localizedOwner,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }, [mcpServers, mcpStatusFilter, clientFilter, searchQuery, displayClientName]);

  const allRows = useMemo<InventoryRow[]>(() => {
    const entityRows: InventoryRow[] = entities.map((entity) => ({
      kind: 'entity',
      entryId: entity.entryId,
      entity,
      group: groupByEntityId.get(entity.entryId),
    }));
    const unlinkedRows: InventoryRow[] = unlinkedMounts.map((mount) => ({
      kind: 'unlinked',
      entryId: mount.entryId,
      mount,
    }));
    return [...entityRows, ...unlinkedRows];
  }, [entities, groupByEntityId, unlinkedMounts]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allRows.filter((row) => {
      if (statusFilter === 'mounted') {
        if (row.kind !== 'entity' || row.entity.mounts.length === 0) {
          return false;
        }
      } else if (statusFilter === 'duplicates') {
        if (row.kind !== 'entity' || row.group?.kind !== 'duplicateCopies') {
          return false;
        }
      } else if (statusFilter === 'dangling') {
        if (row.kind !== 'unlinked') {
          return false;
        }
      } else if (statusFilter === 'depsMissing') {
        if (row.kind !== 'entity' || row.entity.depsMissing.length === 0) {
          return false;
        }
      }

      if (clientFilter) {
        if (row.kind === 'entity') {
          const matchesClient =
            row.entity.clientId === clientFilter ||
            row.entity.mounts.some((m) => m.clientId === clientFilter);
          if (!matchesClient) return false;
        } else if (row.mount.clientId !== clientFilter) {
          return false;
        }
      }

      if (q) {
        if (row.kind === 'entity') {
          const { entity } = row;
          const localizedOwner = displayClientName(entity.clientId);
          const haystack = [
            entity.name,
            entity.description ?? '',
            entity.path,
            entity.clientId,
            localizedOwner,
            ...entity.mounts.flatMap((m) => [
              m.name,
              m.path,
              m.clientId,
              displayClientName(m.clientId),
            ]),
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(q)) return false;
        } else {
          const { mount } = row;
          const localizedOwner = displayClientName(mount.clientId);
          const haystack = [
            mount.name,
            mount.path,
            mount.targetPath ?? '',
            mount.clientId,
            localizedOwner,
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(q)) return false;
        }
      }

      return true;
    });
  }, [allRows, statusFilter, clientFilter, searchQuery, displayClientName]);

  const getItemKey = useCallback(
    (index: number) => filteredRows[index]?.entryId ?? index,
    [filteredRows],
  );

  const virtualizer = useVirtualizer({
    count: filteredRows.length,
    getItemKey,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 84,
    overscan: 8,
    initialRect: { width: 520, height: 520 },
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : 84;
    },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) return;
      const emit = () => {
        const rect = el.getBoundingClientRect();
        cb({
          width: rect.width > 0 ? rect.width : 520,
          height: rect.height > 0 ? rect.height : 520,
        });
      };
      emit();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(emit);
      observer.observe(el);
      return () => observer.disconnect();
    },
  });

  useEffect(() => {
    if (!clientMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || clientFilterWrapRef.current?.contains(target)) return;
      setClientMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [clientMenuOpen]);

  useEffect(() => {
    if (!clientMenuOpen) return;
    const selectedIdx = Math.max(0, ['', ...availableClients].indexOf(clientFilter));
    clientOptionRefs.current[selectedIdx]?.focus();
  }, [clientMenuOpen, availableClients, clientFilter]);

  useEffect(() => {
    if (!visible) setClientMenuOpen(false);
  }, [visible]);

  if (!visible) return null;

  const hasActiveFilters =
    statusFilter !== 'all' ||
    mcpStatusFilter !== 'all' ||
    clientFilter !== '' ||
    searchQuery.trim() !== '';
  const revealLabel = revealActionTitle(platform, locale);

  const selectedRow =
    filteredRows.find((r) => r.entryId === selectedEntryId) ?? filteredRows[0] ?? null;

  const resetFilters = () => {
    setStatusFilter('all');
    setMcpStatusFilter('all');
    setClientFilter('');
    setSearchQuery('');
  };

  const renderGroupBadge = (group?: SkillDedupeGroupDTO) => {
    if (!group) return null;
    if (group.kind === 'duplicateCopies') {
      return <span className="inventory-badge is-warn">{t('inventory.group.duplicateCopies')}</span>;
    }
    if (group.kind === 'sharedMounts') {
      return <span className="inventory-badge is-accent">{t('inventory.group.sharedMounts')}</span>;
    }
    if (group.kind === 'nameCollision') {
      return <span className="inventory-badge is-risk">{t('inventory.group.nameCollision')}</span>;
    }
    return null;
  };

  const renderClientChip = (clientId: string) => (
    <span key={clientId} className="inventory-client-chip">
      {clientId === SHARED_SKILLS_LIBRARY_CLIENT_ID ? (
        <Blocks size={13} style={{ color: 'var(--chart-4)', flexShrink: 0 }} />
      ) : (
        <ClientLogo clientId={clientId} effectiveTheme={effectiveTheme} size={14} />
      )}
      <span className="inventory-client-chip-label">{displayClientName(clientId)}</span>
    </span>
  );

  const renderClientFilterIcon = (clientId: string, size = 15) => {
    if (!clientId) {
      return <Layers size={size - 1} className="inventory-client-option-fallback-icon" />;
    }
    if (clientId === SHARED_SKILLS_LIBRARY_CLIENT_ID) {
      return <Blocks size={size - 1} style={{ color: 'var(--chart-4)', flexShrink: 0 }} />;
    }
    return <ClientLogo clientId={clientId} effectiveTheme={effectiveTheme} size={size} />;
  };

  const clientFilterOptions = ['', ...availableClients];

  const handleClientMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setClientMenuOpen(false);
      clientTriggerRef.current?.focus();
      return;
    }
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      event.preventDefault();
      const count = clientFilterOptions.length;
      const activeIdx = clientOptionRefs.current.findIndex((el) => el === document.activeElement);
      const current = activeIdx >= 0 ? activeIdx : Math.max(0, clientFilterOptions.indexOf(clientFilter));
      let next = current;
      if (event.key === 'ArrowDown') next = (current + 1) % count;
      else if (event.key === 'ArrowUp') next = (current - 1 + count) % count;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = count - 1;
      clientOptionRefs.current[next]?.focus();
    }
  };

  const renderMcpStatusBadge = (server: MCPServerDTO) => {
    const tone =
      server.status === 'ok'
        ? 'is-good'
        : server.status === 'warn'
          ? 'is-warn'
          : server.status === 'broken'
            ? 'is-risk'
            : 'is-muted';
    return (
      <span className={`inventory-badge ${tone}`}>{localizeMCPStatus(server.status, translator)}</span>
    );
  };

  const renderMcpRow = (server: MCPServerDTO) => {
    const reason = localizeMCPStatusReason(server, translator);
    const weakCache =
      server.statusReason === 'launcherCacheReady' || server.statusReason === 'launcherCacheOnly';
    return (
      <button
        type="button"
        key={server.entryId}
        className={`inventory-row-btn ${selectedMcpId === server.entryId ? 'is-selected' : ''}`}
        onClick={() => setSelectedMcpId(server.entryId)}
        data-testid={`inventory-mcp-row-${server.entryId}`}
      >
        <span className="inventory-row-main">
          <span className="inventory-row-name">{server.name}</span>
          <span className="inventory-row-chips">
            {renderMcpStatusBadge(server)}
            <span className="inventory-badge is-accent">
              {t(`inventory.mcp.transport.${server.transport}`)}
            </span>
            {server.scope === 'project' ? (
              <span className="inventory-badge">{t('inventory.mcp.scope.project')}</span>
            ) : null}
            {renderClientChip(server.clientId)}
          </span>
          {reason ? (
            <span className="inventory-row-desc" data-testid={`inventory-mcp-reason-${server.entryId}`}>
              {reason}
              {weakCache ? t('inventory.mcp.weakCacheHint') : ''}
              {server.commandOutsidePath ? ` ${t('inventory.mcp.outsidePathHint')}` : ''}
            </span>
          ) : null}
        </span>
      </button>
    );
  };

  const renderMcpDetail = () => {
    const server = mcpServers.find((s) => s.entryId === selectedMcpId);
    if (!server) return null;
    const reason = localizeMCPStatusReason(server, translator);
    const scopeLabel =
      server.scope === 'project'
        ? server.projectPath
          ? `${t('inventory.mcp.scope.project')} · ${server.projectPath}`
          : t('inventory.mcp.scope.project')
        : server.scope === 'user'
          ? t('inventory.mcp.scope.user')
          : server.scope;
    const row = (label: string, value: ReactNode, testId?: string) => (
      <div className="inventory-kv-row" key={label}>
        <span className="inventory-kv-label">{label}</span>
        <span className="inventory-kv-value" data-testid={testId}>
          {value}
        </span>
      </div>
    );
    return (
      <aside className="inventory-detail-pane" data-testid="inventory-mcp-detail">
        <div className="inventory-detail-header">
          <h3 className="inventory-detail-title">{server.name}</h3>
          <div className="inventory-row-chips">
            {renderMcpStatusBadge(server)}
            {renderClientChip(server.clientId)}
          </div>
        </div>

        <div className="inventory-detail-actions">
          <button
            type="button"
            className="btn-subtle-pill"
            onClick={() => onReveal(server.entryId)}
            data-testid="inventory-mcp-detail-reveal"
          >
            <FolderOpen size={13} />
            <span>{revealLabel}</span>
          </button>
          <button
            type="button"
            className="btn-subtle-pill"
            onClick={() => onCopyPath(server.configPath)}
            data-testid="inventory-mcp-detail-copy"
          >
            <Copy size={13} />
            <span>{t('inventory.action.copyPath')}</span>
          </button>
        </div>

        {reason ? <p className="inventory-detail-reason">{reason}</p> : null}
        {server.command ? row(t('inventory.mcp.command'), <code>{server.command}</code>) : null}
        {server.args.length > 0 ? row(t('inventory.mcp.args'), <code>{server.args.join(' ')}</code>) : null}
        {server.url ? row(t('inventory.mcp.url'), <code>{server.url}</code>) : null}
        {server.envKeys.length > 0 ? row(t('inventory.mcp.envKeys'), server.envKeys.join(', ')) : null}
        {server.headerKeys.length > 0 ? row(t('inventory.mcp.headerKeys'), server.headerKeys.join(', ')) : null}
        {row(t('inventory.mcp.configFile'), <MiddleEllipsisPath path={server.configPath} />)}
        {row(t('inventory.mcp.scope'), scopeLabel)}
        <p className="inventory-detail-footnote">{t('inventory.mcp.redactedHint')}</p>
      </aside>
    );
  };

  const renderDetailPanel = () => {
    if (!selectedRow) {
      return (
        <aside className="inventory-detail-pane" data-testid="inventory-detail-panel">
          <div className="inventory-empty-stage">
            <Blocks size={26} style={{ color: 'var(--text-tertiary)' }} />
            <h3 className="inventory-empty-title">{t('inventory.detail.emptyTitle')}</h3>
            <p className="inventory-empty-hint">{t('inventory.detail.emptyHint')}</p>
          </div>
        </aside>
      );
    }

    if (selectedRow.kind === 'unlinked') {
      const { mount } = selectedRow;
      const isDangling = mount.kind === 'dangling';
      return (
        <aside className="inventory-detail-pane" data-testid="inventory-detail-panel">
          <div className="inventory-detail-header">
            <div className="inventory-detail-title-row">
              <h3 className="inventory-detail-title">{mount.name}</h3>
              <span className={`inventory-badge ${isDangling ? 'is-risk' : 'is-warn'}`}>
                <Link2Off size={11} />
                {isDangling ? t('inventory.badge.dangling') : t('inventory.badge.unresolved')}
              </span>
            </div>
            <div className="inventory-row-chips">
              {renderClientChip(mount.clientId)}
              {mount.trust === 'localUnverified' && (
                <span className="inventory-badge is-warn" title={t('inventory.badge.unverifiedPluginHint')}>
                  {t('inventory.badge.unverifiedPlugin')}
                </span>
              )}
            </div>
          </div>

          <div className="inventory-detail-actions">
            <button
              type="button"
              className="btn-subtle-pill"
              onClick={() => onReveal(mount.entryId)}
              data-testid="inventory-detail-reveal"
            >
              <FolderOpen size={13} />
              <span>{revealLabel}</span>
            </button>
            <button
              type="button"
              className="btn-subtle-pill"
              onClick={() => onCopyPath(mount.path)}
              data-testid="inventory-detail-copy-path"
            >
              <Copy size={13} />
              <span>{t('inventory.action.copyPath')}</span>
            </button>
          </div>

          <div className="inventory-hint-box is-warn">
            <AlertTriangle size={14} style={{ color: 'var(--text-review)', flexShrink: 0, marginTop: 1 }} />
            <span>
              {isDangling
                ? t('inventory.detail.unlinkedHintDangling')
                : t('inventory.detail.unlinkedHintUnresolved')}
            </span>
          </div>

          <div className="inventory-meta-grid">
            <div className="inventory-meta-item is-wide">
              <span className="inventory-meta-label">{t('inventory.detail.path')}</span>
              <span className="inventory-meta-value mono-path">{mount.path}</span>
            </div>
            {mount.targetPath ? (
              <div className="inventory-meta-item is-wide">
                <span className="inventory-meta-label">{t('inventory.detail.targetPath')}</span>
                <span className="inventory-meta-value mono-path">{mount.targetPath}</span>
              </div>
            ) : null}
          </div>
        </aside>
      );
    }

    const { entity, group } = selectedRow;
    const groupMembers: SkillEntityDTO[] = group
      ? group.entityIds
          .map((id) => entityById.get(id))
          .filter((item): item is SkillEntityDTO => item !== undefined)
      : [];
    const totalSharedInFocus = Math.max(0, entity.sharedBytes);

    return (
      <aside className="inventory-detail-pane" data-testid="inventory-detail-panel">
        <div className="inventory-detail-header">
          <div className="inventory-detail-title-row">
            <h3 className="inventory-detail-title">{entity.name}</h3>
            <div className="inventory-row-chips">
              {entity.version ? (
                <span className="inventory-badge mono-num">{entity.version}</span>
              ) : null}
              {renderGroupBadge(group)}
              {entity.managedByLock ? (
                <span className="inventory-badge is-accent" title={t('inventory.badge.lockManagedHint')}>
                  <Lock size={11} />
                  {t('inventory.badge.lockManaged')}
                </span>
              ) : null}
              {entity.trust === 'localUnverified' ? (
                <span className="inventory-badge is-warn" title={t('inventory.badge.unverifiedPluginHint')}>
                  {t('inventory.badge.unverifiedPlugin')}
                </span>
              ) : null}
            </div>
          </div>

          {entity.description ? (
            <p className="inventory-detail-desc">{entity.description}</p>
          ) : null}

          <div className="inventory-row-chips">{renderClientChip(entity.clientId)}</div>
        </div>

        <div className="inventory-detail-actions">
          <button
            type="button"
            className="btn-subtle-pill"
            onClick={() => onReveal(entity.entryId)}
            data-testid="inventory-detail-reveal"
          >
            <FolderOpen size={13} />
            <span>{revealLabel}</span>
          </button>
          <button
            type="button"
            className="btn-subtle-pill"
            onClick={() => onCopyPath(entity.path)}
            data-testid="inventory-detail-copy-path"
          >
            <Copy size={13} />
            <span>{t('inventory.action.copyPath')}</span>
          </button>
        </div>

        <div className="inventory-meta-grid">
          <div className="inventory-meta-item is-wide">
            <span className="inventory-meta-label">{t('inventory.detail.path')}</span>
            <span className="inventory-meta-value mono-path">{entity.path}</span>
          </div>
          <div className="inventory-meta-item">
            <span className="inventory-meta-label">{t('inventory.detail.size')}</span>
            <span className="inventory-meta-value mono-num">{formatBytes(entity.sizeBytes)}</span>
          </div>
          <div className="inventory-meta-item">
            <span className="inventory-meta-label">{t('inventory.detail.reclaimable')}</span>
            <span className="inventory-meta-value mono-num">{formatBytes(entity.reclaimableBytes)}</span>
          </div>
          <div className="inventory-meta-item">
            <span className="inventory-meta-label">{t('inventory.detail.fileCount')}</span>
            <span className="inventory-meta-value mono-num">{entity.fileCount}</span>
          </div>
          <div className="inventory-meta-item">
            <span className="inventory-meta-label">{t('inventory.detail.modifiedAt')}</span>
            <span className="inventory-meta-value mono-num">
              {formatShortDateTime(entity.modifiedAt, locale)}
            </span>
          </div>
        </div>

        {totalSharedInFocus > 0 ? (
          <div className="inventory-hint-box" data-testid="inventory-shared-bytes-hint">
            <Info size={14} style={{ color: 'var(--text-link)', flexShrink: 0, marginTop: 1 }} />
            <span>{t('inventory.detail.sharedBytesHint', { size: formatBytes(totalSharedInFocus) })}</span>
          </div>
        ) : null}

        {(entity.depsMissing ?? []).length > 0 ? (
          <section className="inventory-section">
            <h4 className="inventory-section-title">{t('inventory.detail.depsMissingTitle')}</h4>
            <div className="inventory-row-chips">
              {(entity.depsMissing ?? []).map((dep) => (
                <span key={dep} className="inventory-badge is-warn">
                  {dep}
                </span>
              ))}
            </div>
          </section>
        ) : null}

        {(entity.depsUnknown ?? []).length > 0 ? (
          <section className="inventory-section" data-testid="inventory-deps-unknown">
            <h4 className="inventory-section-title">{t('inventory.detail.depsUnknownTitle')}</h4>
            <p className="inventory-empty-hint">{t('inventory.detail.depsUnknownHint')}</p>
            <div className="inventory-row-chips">
              {(entity.depsUnknown ?? []).map((dep) => (
                <span key={dep} className="inventory-badge">
                  {dep}
                </span>
              ))}
            </div>
          </section>
        ) : null}

        <section className="inventory-section">
          <h4 className="inventory-section-title">
            {t('inventory.detail.mountsTitle', { count: entity.mounts.length })}
          </h4>
          {entity.mounts.length === 0 ? (
            <span className="inventory-meta-label">{t('inventory.detail.noMounts')}</span>
          ) : (
            <div className="inventory-member-list">
              {entity.mounts.map((mount) => (
                <div key={mount.entryId} className="inventory-member-card">
                  <div className="inventory-member-top">
                    {renderClientChip(mount.clientId)}
                    <div className="inventory-member-actions">
                      <button
                        type="button"
                        className="row-action-btn"
                        title={revealLabel}
                        aria-label={revealLabel}
                        onClick={() => onReveal(mount.entryId)}
                      >
                        <FolderOpen size={12} />
                      </button>
                      <button
                        type="button"
                        className="row-action-btn"
                        title={t('inventory.action.copyPath')}
                        aria-label={t('inventory.action.copyPath')}
                        onClick={() => onCopyPath(mount.path)}
                      >
                        <Copy size={12} />
                      </button>
                    </div>
                  </div>
                  <span className="inventory-member-path mono-path">{mount.path}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {group && groupMembers.length > 1 ? (
          <section className="inventory-section" data-testid="inventory-group-breakdown">
            <h4 className="inventory-section-title">
              <span>{t('inventory.detail.groupTitle')}</span>
              <span className="inventory-badge mono-num">
                {t('inventory.group.count', { count: groupMembers.length })}
              </span>
              {group.switchedForDependents ? (
                <span className="inventory-badge is-accent">
                  {t('inventory.badge.dependentSwitch')}
                </span>
              ) : null}
            </h4>

            <div className="inventory-member-list">
              {groupMembers.map((member) => {
                const isKept = group.keptEntityId === member.entryId;
                const isRemovable = group.removableEntityIds.includes(member.entryId);
                const isProtected = !isKept && !isRemovable;
                return (
                  <div
                    key={member.entryId}
                    className={`inventory-member-card ${member.entryId === entity.entryId ? 'is-current' : ''}`}
                    data-testid={`inventory-group-member-${member.entryId}`}
                  >
                    <div className="inventory-member-top">
                      <div className="inventory-row-chips">
                        {isRemovable && (
                          <input
                            type="checkbox"
                            className="inventory-check-input"
                            data-testid={`inventory-detail-check-${member.entryId}`}
                            aria-label={member.name}
                            checked={checkedIds.has(member.entryId)}
                            disabled={cleanupControlsDisabled}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => toggleChecked(member.entryId)}
                          />
                        )}
                        {renderClientChip(member.clientId)}
                        {isKept ? (
                          <span className="inventory-badge is-good">
                            <ShieldCheck size={11} />
                            {t('inventory.detail.keptLabel')}
                          </span>
                        ) : isRemovable ? (
                          <span className="inventory-badge is-warn">
                            {t('inventory.detail.removableLabel')}
                          </span>
                        ) : (
                          <span className="inventory-badge is-accent">
                            <Lock size={11} />
                            {t('inventory.detail.protectedLabel')}
                          </span>
                        )}
                        {member.managedByLock ? (
                          <span className="inventory-badge is-accent">
                            {t('inventory.badge.lockManaged')}
                          </span>
                        ) : null}
                        {member.dependentMountCount > 0 ? (
                          <span className="inventory-badge">
                            {isProtected
                              ? t('inventory.detail.protectedDependents', { count: member.dependentMountCount })
                              : t('inventory.badge.dependentMounts', { count: member.dependentMountCount })}
                          </span>
                        ) : null}
                      </div>
                      <span className="inventory-row-size mono-num">{formatBytes(member.sizeBytes)}</span>
                    </div>
                    <span className="inventory-member-path mono-path">{member.path}</span>
                    <div className="inventory-member-actions">
                      <button
                        type="button"
                        className="row-action-btn"
                        title={revealLabel}
                        aria-label={revealLabel}
                        onClick={() => onReveal(member.entryId)}
                      >
                        <FolderOpen size={12} />
                      </button>
                      <button
                        type="button"
                        className="row-action-btn"
                        title={t('inventory.action.copyPath')}
                        aria-label={t('inventory.action.copyPath')}
                        onClick={() => onCopyPath(member.path)}
                      >
                        <Copy size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
      </aside>
    );
  };

  return (
    <div className="inventory-root" data-testid="inventory-view">
      <div className="inventory-header">
        <div className="inventory-header-top">
          <div className="inventory-title-group">
            <div className="inventory-title-row">
              <h1 className="inventory-title">{t('inventory.title')}</h1>
            </div>
            <p className="inventory-subtitle">{t('inventory.subtitle')}</p>
          </div>
          <div className="inventory-header-actions">
            <button
              type="button"
              className="btn-subtle-pill"
              onClick={onRefresh}
              disabled={loading}
              data-testid="inventory-refresh-btn"
            >
              <RefreshCw size={13} className={loading ? 'inventory-spin' : undefined} />
              <span>{loading ? t('inventory.refreshing') : t('inventory.refresh')}</span>
            </button>
          </div>
        </div>

        <div className="inventory-controls-row">
          <div className="segmented-track" role="tablist" aria-label={t('inventory.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'skills'}
              className={`segmented-btn ${activeTab === 'skills' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('skills');
                setSelectedMcpId(null);
              }}
              data-testid="inventory-tab-skills"
            >
              <span>{t('inventory.tab.skills')}</span>
              <span className="inventory-tab-count mono-num">
                {entities.length + unlinkedMounts.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'mcp'}
              className={`segmented-btn ${activeTab === 'mcp' ? 'active' : ''}`}
              onClick={() => {
                setActiveTab('mcp');
                setSelectedMcpId(null);
              }}
              data-testid="inventory-tab-mcp"
            >
              <span>{t('inventory.tab.mcp')}</span>
              <span className="inventory-tab-count mono-num">{mcpServers.length}</span>
            </button>
          </div>
        </div>

        {data ? (
          <>
            <div className="inventory-summary-bar" data-testid="inventory-summary-bar">
              <button
                type="button"
                className={`inventory-stat-card ${activeTab === 'skills' && statusFilter === 'all' ? 'is-active' : ''}`}
                aria-pressed={activeTab === 'skills' && statusFilter === 'all'}
                data-testid="inventory-stat-skills"
                onClick={() => {
                  setActiveTab('skills');
                  setStatusFilter('all');
                  setSelectedMcpId(null);
                }}
              >
                <span className="inventory-stat-label">{t('inventory.summary.skills')}</span>
                <span className="inventory-stat-value mono-num">{summaryStats.skillsCount}</span>
              </button>
              <button
                type="button"
                className={`inventory-stat-card ${activeTab === 'skills' && statusFilter === 'mounted' ? 'is-active' : ''}`}
                aria-pressed={activeTab === 'skills' && statusFilter === 'mounted'}
                data-testid="inventory-stat-mounts"
                onClick={() => {
                  if (activeTab === 'skills' && statusFilter === 'mounted') {
                    setStatusFilter('all');
                  } else {
                    setActiveTab('skills');
                    setStatusFilter('mounted');
                    setSelectedMcpId(null);
                  }
                }}
              >
                <span className="inventory-stat-label">{t('inventory.summary.mounts')}</span>
                <span className="inventory-stat-value mono-num">{summaryStats.mountsCount}</span>
              </button>
              <button
                type="button"
                className={`inventory-stat-card ${activeTab === 'skills' && statusFilter === 'duplicates' ? 'is-active' : ''}`}
                aria-pressed={activeTab === 'skills' && statusFilter === 'duplicates'}
                data-testid="inventory-stat-duplicates"
                onClick={() => {
                  if (activeTab === 'skills' && statusFilter === 'duplicates') {
                    setStatusFilter('all');
                  } else {
                    setActiveTab('skills');
                    setStatusFilter('duplicates');
                    setSelectedMcpId(null);
                  }
                }}
              >
                <span className="inventory-stat-label">{t('inventory.summary.duplicateCopies')}</span>
                <span
                  className={`inventory-stat-value mono-num ${summaryStats.duplicateGroups > 0 ? 'is-warn' : ''}`}
                >
                  {summaryStats.duplicateGroups}
                </span>
              </button>
              <button
                type="button"
                className={`inventory-stat-card ${activeTab === 'skills' && statusFilter === 'dangling' ? 'is-active' : ''}`}
                aria-pressed={activeTab === 'skills' && statusFilter === 'dangling'}
                data-testid="inventory-stat-dangling"
                onClick={() => {
                  if (activeTab === 'skills' && statusFilter === 'dangling') {
                    setStatusFilter('all');
                  } else {
                    setActiveTab('skills');
                    setStatusFilter('dangling');
                    setSelectedMcpId(null);
                  }
                }}
              >
                <span className="inventory-stat-label">{t('inventory.summary.dangling')}</span>
                <span
                  className={`inventory-stat-value mono-num ${summaryStats.unlinkedCount > 0 ? 'is-warn' : ''}`}
                >
                  {summaryStats.unlinkedCount}
                </span>
              </button>
              <button
                type="button"
                className={`inventory-stat-card ${activeTab === 'skills' && statusFilter === 'depsMissing' ? 'is-active' : ''}`}
                aria-pressed={activeTab === 'skills' && statusFilter === 'depsMissing'}
                data-testid="inventory-stat-deps-missing"
                onClick={() => {
                  if (activeTab === 'skills' && statusFilter === 'depsMissing') {
                    setStatusFilter('all');
                  } else {
                    setActiveTab('skills');
                    setStatusFilter('depsMissing');
                    setSelectedMcpId(null);
                  }
                }}
              >
                <span className="inventory-stat-label">{t('inventory.summary.depsMissing')}</span>
                <span
                  className={`inventory-stat-value mono-num ${summaryStats.depsMissingCount > 0 ? 'is-warn' : ''}`}
                >
                  {summaryStats.depsMissingCount}
                </span>
              </button>
              <button
                type="button"
                className={`inventory-stat-card ${activeTab === 'mcp' && mcpStatusFilter === 'suspect' ? 'is-active' : ''}`}
                aria-pressed={activeTab === 'mcp' && mcpStatusFilter === 'suspect'}
                data-testid="inventory-stat-mcp-suspect"
                onClick={() => {
                  if (activeTab === 'mcp' && mcpStatusFilter === 'suspect') {
                    setMcpStatusFilter('all');
                  } else {
                    setActiveTab('mcp');
                    setMcpStatusFilter('suspect');
                    setSelectedMcpId(null);
                  }
                }}
              >
                <span className="inventory-stat-label">{t('inventory.summary.mcpSuspect')}</span>
                <span
                  className={`inventory-stat-value mono-num ${summaryStats.mcpSuspectCount > 0 ? 'is-warn' : ''}`}
                >
                  {summaryStats.mcpSuspectCount}
                </span>
              </button>
              <button
                type="button"
                className={`inventory-stat-card ${activeTab === 'skills' && statusFilter === 'duplicates' ? 'is-active' : ''}`}
                aria-pressed={activeTab === 'skills' && statusFilter === 'duplicates'}
                data-testid="inventory-stat-reclaimable"
                onClick={() => {
                  if (activeTab === 'skills' && statusFilter === 'duplicates') {
                    setStatusFilter('all');
                  } else {
                    setActiveTab('skills');
                    setStatusFilter('duplicates');
                    setSelectedMcpId(null);
                  }
                }}
              >
                <span className="inventory-stat-label">{t('inventory.summary.reclaimable')}</span>
                <span className="inventory-stat-value mono-num is-accent">
                  {formatBytes(summaryStats.reclaimableBytes)}
                </span>
              </button>
            </div>

            {rejectedSources.length > 0 ? (
              <div className="inventory-rejected-banner" data-testid="inventory-rejected-banner">
                <div className="inventory-rejected-head">
                  <AlertTriangle size={14} style={{ color: 'var(--text-review)', flexShrink: 0 }} />
                  <span className="inventory-rejected-title">
                    {t('inventory.rejected.bannerTitle', { count: rejectedSources.length })}
                  </span>
                  <button
                    type="button"
                    className="btn-subtle-pill"
                    onClick={() => setRejectedExpanded((prev) => !prev)}
                    data-testid="inventory-rejected-toggle"
                  >
                    <span>
                      {rejectedExpanded
                        ? t('inventory.rejected.toggleHide')
                        : t('inventory.rejected.toggleShow')}
                    </span>
                    {rejectedExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                </div>

                {rejectedExpanded ? (
                  <div className="inventory-rejected-list" data-testid="inventory-rejected-list">
                    {rejectedSources.map((src, idx) => (
                      <div key={`${src.clientId}-${src.rawPath}-${idx}`} className="inventory-rejected-item">
                        <span className="inventory-rejected-path mono-path">
                          {displayClientName(src.clientId)} · {src.rawPath}
                        </span>
                        <span className="inventory-rejected-reason">
                          {localizeRejectedInventorySourceReason(src, translator)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="inventory-controls-row">
              <div className="segmented-track">
                {activeTab === 'mcp' ? (
                  <>
                    <button
                      type="button"
                      className={`segmented-btn ${mcpStatusFilter === 'all' ? 'active' : ''}`}
                      onClick={() => setMcpStatusFilter('all')}
                      data-testid="inventory-filter-mcp-all"
                    >
                      {t('inventory.filter.all')}
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${mcpStatusFilter === 'suspect' ? 'active' : ''}`}
                      onClick={() => setMcpStatusFilter('suspect')}
                      data-testid="inventory-filter-mcp-suspect"
                    >
                      {t('inventory.mcp.filter.suspect')}
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${mcpStatusFilter === 'unknown' ? 'active' : ''}`}
                      onClick={() => setMcpStatusFilter('unknown')}
                      data-testid="inventory-filter-mcp-unknown"
                    >
                      {t('inventory.mcp.filter.unknown')}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`segmented-btn ${statusFilter === 'all' ? 'active' : ''}`}
                      onClick={() => setStatusFilter('all')}
                      data-testid="inventory-filter-all"
                    >
                      {t('inventory.filter.all')}
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${statusFilter === 'duplicates' ? 'active' : ''}`}
                      onClick={() => setStatusFilter('duplicates')}
                      data-testid="inventory-filter-duplicates"
                    >
                      {t('inventory.filter.duplicateCopies')}
                    </button>
                    <button
                      type="button"
                      className={`segmented-btn ${statusFilter === 'dangling' ? 'active' : ''}`}
                      onClick={() => setStatusFilter('dangling')}
                      data-testid="inventory-filter-dangling"
                    >
                      {t('inventory.filter.unlinked')}
                    </button>
                  </>
                )}
              </div>

              <div className="inventory-client-dropdown" ref={clientFilterWrapRef}>
                <button
                  ref={clientTriggerRef}
                  type="button"
                  className={`inventory-client-trigger ${clientMenuOpen ? 'is-open' : ''} ${clientFilter ? 'is-filtered' : ''}`}
                  aria-haspopup="listbox"
                  aria-expanded={clientMenuOpen}
                  aria-label={t('inventory.filter.clientAll')}
                  data-testid="inventory-filter-client"
                  onClick={() => setClientMenuOpen((open) => !open)}
                >
                  <span className="inventory-client-trigger-main">
                    {renderClientFilterIcon(clientFilter, 14)}
                    <span className="inventory-client-trigger-label">
                      {clientFilter ? displayClientName(clientFilter) : t('inventory.filter.clientAll')}
                    </span>
                  </span>
                  <ChevronDown
                    size={13}
                    className={`inventory-client-trigger-chevron ${clientMenuOpen ? 'is-open' : ''}`}
                  />
                </button>

                <Presence present={clientMenuOpen}>
                  <div
                    role="listbox"
                    aria-label={t('inventory.filter.clientAll')}
                    className="inventory-client-menu motion-popover"
                    data-testid="inventory-filter-client-menu"
                    onKeyDown={handleClientMenuKeyDown}
                  >
                    {clientFilterOptions.map((cid, index) => {
                      const selected = clientFilter === cid;
                      const label = cid ? displayClientName(cid) : t('inventory.filter.clientAll');
                      return (
                        <button
                          key={cid || '__all__'}
                          ref={(el) => {
                            clientOptionRefs.current[index] = el;
                          }}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className={`inventory-client-option ${selected ? 'is-selected' : ''}`}
                          data-testid={`inventory-filter-client-option-${cid || 'all'}`}
                          onClick={() => {
                            setClientFilter(cid);
                            setClientMenuOpen(false);
                            clientTriggerRef.current?.focus();
                          }}
                        >
                          <span className="inventory-client-option-main">
                            {renderClientFilterIcon(cid, 16)}
                            <span className="inventory-client-option-label">{label}</span>
                          </span>
                          <span className="inventory-client-option-check" aria-hidden="true">
                            {selected ? <Check size={13} /> : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </Presence>
              </div>

              <div className="inventory-search-box">
                <Search size={13} style={{ flexShrink: 0 }} />
                <input
                  type="search"
                  className="inventory-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('inventory.searchPlaceholder')}
                  aria-label={t('inventory.searchPlaceholder')}
                  data-testid="inventory-search-input"
                />
              </div>
            </div>
          </>
        ) : null}
      </div>

      {loading && !data ? (
        <div className="inventory-empty-stage" data-testid="inventory-loading">
          <RefreshCw size={24} className="inventory-spin" style={{ color: 'var(--chart-4)' }} />
          <p className="inventory-empty-hint">{t('inventory.loading')}</p>
        </div>
      ) : activeTab === 'mcp' ? (
        mcpServers.length === 0 ? (
          <div className="inventory-empty-stage" data-testid="inventory-mcp-empty">
            <Server size={30} style={{ color: 'var(--chart-4)' }} />
            <h2 className="inventory-empty-title">{t('inventory.mcp.emptyTitle')}</h2>
            <p className="inventory-empty-hint">{t('inventory.mcp.emptyHint')}</p>
          </div>
        ) : (
          <div className="inventory-mcp-layout">
            <div className="inventory-list-pane">
              <div className="inventory-list-viewport" data-testid="inventory-list-viewport">
                {filteredMcpServers.length === 0 ? (
                  <p className="inventory-empty-hint">{t('inventory.mcp.emptyFilteredTitle')}</p>
                ) : (
                  filteredMcpServers.map(renderMcpRow)
                )}
              </div>
            </div>
            {renderMcpDetail()}
          </div>
        )
      ) : allRows.length === 0 ? (
        <div className="inventory-empty-stage" data-testid="inventory-empty-skills">
          <Blocks size={28} style={{ color: 'var(--text-tertiary)' }} />
          <h2 className="inventory-empty-title">{t('inventory.empty.skillsTitle')}</h2>
          <p className="inventory-empty-hint">{t('inventory.empty.skillsHint')}</p>
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="inventory-empty-stage" data-testid="inventory-empty-matches">
          <Search size={26} style={{ color: 'var(--text-tertiary)' }} />
          <h2 className="inventory-empty-title">{t('inventory.empty.noMatchesTitle')}</h2>
          <p className="inventory-empty-hint">{t('inventory.empty.noMatchesHint')}</p>
          {hasActiveFilters ? (
            <button
              type="button"
              className="btn-subtle-pill"
              onClick={resetFilters}
              data-testid="inventory-reset-filters"
            >
              {t('inventory.resetFilters')}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="inventory-body">
          <div className="inventory-list-pane">
            <div
              ref={listScrollRef}
              className="inventory-list-viewport"
              data-testid="inventory-list-viewport"
            >
              <div
                className="inventory-virtual-inner"
                style={{ height: virtualizer.getTotalSize() }}
              >
                {virtualizer.getVirtualItems().map((virtualItem) => {
                  const row = filteredRows[virtualItem.index];
                  if (!row) return null;
                  const isSelected = selectedRow?.entryId === row.entryId;

                  if (row.kind === 'unlinked') {
                    const { mount } = row;
                    const isDangling = mount.kind === 'dangling';
                    return (
                      <div
                        key={virtualItem.key}
                        data-index={virtualItem.index}
                        ref={virtualizer.measureElement}
                        className="inventory-virtual-row"
                        style={{ transform: `translateY(${virtualItem.start}px)` }}
                      >
                        <div
                          role="button"
                          tabIndex={0}
                          className={`inventory-row-btn ${isSelected ? 'is-selected' : ''}`}
                          onClick={() => setSelectedEntryId(row.entryId)}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedEntryId(row.entryId);
                            }
                          }}
                          data-testid={`inventory-row-${row.entryId}`}
                        >
                          <div className="inventory-row-top">
                            <div className="inventory-row-title-wrap">
                              {isDangling && mount.removable && (
                                <input
                                  type="checkbox"
                                  className="inventory-check-input"
                                  data-testid={`inventory-check-${mount.entryId}`}
                                  aria-label={mount.name}
                                  checked={checkedIds.has(mount.entryId)}
                                  disabled={cleanupControlsDisabled}
                                  onClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => e.stopPropagation()}
                                  onChange={() => toggleChecked(mount.entryId)}
                                />
                              )}
                              <span className="inventory-row-name">{mount.name}</span>
                              <span className={`inventory-badge ${isDangling ? 'is-risk' : 'is-warn'}`}>
                                {isDangling
                                  ? t('inventory.badge.dangling')
                                  : t('inventory.badge.unresolved')}
                              </span>
                            </div>
                          </div>
                          <div className="inventory-row-chips">
                            {renderClientChip(mount.clientId)}
                          </div>
                          <MiddleEllipsisPath
                            className="inventory-row-path"
                            path={abbreviatePath(mount.path, platform)}
                            fullPath={mount.path}
                          />
                        </div>
                      </div>
                    );
                  }

                  const { entity, group } = row;
                  const uniqueClientIds = Array.from(
                    new Set([entity.clientId, ...entity.mounts.map((m) => m.clientId)]),
                  );

                  return (
                    <div
                      key={virtualItem.key}
                      data-index={virtualItem.index}
                      ref={virtualizer.measureElement}
                      className="inventory-virtual-row"
                      style={{ transform: `translateY(${virtualItem.start}px)` }}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        className={`inventory-row-btn ${isSelected ? 'is-selected' : ''}`}
                        onClick={() => setSelectedEntryId(row.entryId)}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedEntryId(row.entryId);
                          }
                        }}
                        data-testid={`inventory-row-${row.entryId}`}
                      >
                        <div className="inventory-row-top">
                          <div className="inventory-row-title-wrap">
                            {removableIds.has(entity.entryId) && (
                              <input
                                type="checkbox"
                                className="inventory-check-input"
                                data-testid={`inventory-check-${entity.entryId}`}
                                aria-label={entity.name}
                                checked={checkedIds.has(entity.entryId)}
                                disabled={cleanupControlsDisabled}
                                onClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => e.stopPropagation()}
                                onChange={() => toggleChecked(entity.entryId)}
                              />
                            )}
                            <span className="inventory-row-name">{entity.name}</span>
                            {renderGroupBadge(group)}
                            {entity.depsMissing.length > 0 ? (
                              <span
                                className="inventory-badge is-warn"
                                data-testid={`inventory-deps-badge-${entity.entryId}`}
                              >
                                {t('inventory.row.depsMissing')}: {entity.depsMissing.join(', ')}
                              </span>
                            ) : null}
                            {entity.managedByLock ? (
                              <span className="inventory-badge is-accent">
                                <Lock size={10} />
                                {t('inventory.badge.lockManaged')}
                              </span>
                            ) : null}
                          </div>
                          <span className="inventory-row-size mono-num">
                            {formatBytes(entity.sizeBytes)}
                          </span>
                        </div>
                        <div className="inventory-row-chips">
                          {uniqueClientIds.map((cid) => renderClientChip(cid))}
                        </div>
                        <MiddleEllipsisPath
                          className="inventory-row-path"
                          path={abbreviatePath(entity.path, platform)}
                          fullPath={entity.path}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {renderDetailPanel()}
        </div>
      )}

      {activeTab === 'skills' && removableIds.size > 0 && (
        <footer className="inventory-cleanup-bar" data-testid="inventory-cleanup-bar">
          <button
            type="button"
            className="btn-subtle-pill inventory-cleanup-select"
            data-testid="inventory-select-all"
            disabled={cleanupControlsDisabled}
            onClick={toggleSelectAll}
          >
            {checkedIds.size >= Math.min(removableIds.size, MAX_CLEANUP_BATCH)
              ? t('inventory.cleanup.selectNone')
              : t('inventory.cleanup.selectAll')}
          </button>
          {cleanupStale && (
            <span className="inventory-cleanup-stale">{t('inventory.cleanup.staleHint')}</span>
          )}
          <button
            type="button"
            className="inventory-cleanup-submit"
            data-testid="inventory-cleanup-submit"
            disabled={checkedIds.size === 0 || cleanupControlsDisabled}
            onClick={() => void handleSubmitCleanup()}
          >
            {t('inventory.cleanup.action', {
              count: checkedIds.size,
              bytes: formatBytes(checkedBytes),
            })}
          </button>
        </footer>
      )}

      {cleanupPreview && (
        <InventoryCleanupModal
          preview={cleanupPreview}
          busy={cleanupBusy}
          onCancel={() => setCleanupPreview(null)}
          onConfirm={() => void handleConfirmCleanup()}
        />
      )}
    </div>
  );
}

function InventoryCleanupModal({
  preview,
  busy,
  onCancel,
  onConfirm,
}: {
  preview: InventoryPreviewResponse;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t, translator } = useI18n();
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [busy, onCancel]);
  return (
    <div
      className="inventory-cleanup-overlay"
      role="dialog"
      aria-modal="true"
      data-testid="inventory-cleanup-modal"
    >
      <div className="inventory-cleanup-dialog">
        <h3 className="inventory-cleanup-dialog-title">{t('inventory.cleanup.confirmTitle')}</h3>
        <p className="inventory-cleanup-hint">{t('inventory.cleanup.dependencyHint')}</p>
        <ul className="inventory-cleanup-paths">
          {preview.plan.removals.map((r) => (
            <li key={r.entryId} className="inventory-cleanup-path-item">
              <span className="mono-path inventory-cleanup-path-text">{r.path}</span>
              <span className="mono-num inventory-cleanup-path-bytes">{formatBytes(r.bytes)}</span>
            </li>
          ))}
        </ul>
        {preview.plan.skipped.length > 0 && (
          <>
            <h4
              className="inventory-cleanup-skipped-title"
              data-testid="inventory-cleanup-skipped-title"
            >
              {t('inventory.cleanup.skippedTitle', { count: preview.plan.skipped.length })}
            </h4>
            <ul className="inventory-cleanup-skipped">
              {preview.plan.skipped.map((s) => (
                <li key={s.entryId} className="inventory-cleanup-skipped-item">
                  <span className="mono-path inventory-cleanup-path-text">{s.path}</span>
                  <span className="inventory-cleanup-skipped-reason">
                    {translator.resolveLocalizedMessage(s.reasonMessage, s.reason)}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="inventory-cleanup-actions">
          <button
            type="button"
            className="btn-subtle-pill"
            data-testid="inventory-cleanup-cancel"
            onClick={onCancel}
            disabled={busy}
          >
            {t('inventory.cleanup.cancel')}
          </button>
          <button
            type="button"
            className="inventory-cleanup-confirm"
            data-testid="inventory-cleanup-confirm"
            onClick={onConfirm}
            disabled={busy || preview.plan.removals.length === 0}
          >
            {busy ? t('inventory.cleanup.confirmingAction') : t('inventory.cleanup.confirmAction')}
          </button>
        </div>
      </div>
    </div>
  );
}
