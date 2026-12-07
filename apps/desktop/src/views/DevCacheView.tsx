import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  FolderPlus,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { MiddleEllipsisPath } from '../components/MiddleEllipsisPath';
import {
  localizeDevCacheStatusReason,
  localizeDevCacheSubLabel,
  useI18n,
} from '../i18n';
import {
  abbreviatePath,
  formatBytes,
  revealActionTitle,
  trashName,
} from '../lib/format';
import type {
  DevCacheEcosystem,
  DevCacheExecuteResultDTO,
  DevCachePreviewItemDTO,
  DevCachePreviewResultDTO,
  DevCacheScanItemDTO,
  DevCacheSnapshotDTO,
  PlatformKind,
} from '../rpc/types';
import './DevCacheView.css';

type EcosystemFilter = 'all' | DevCacheEcosystem;

const ECOSYSTEM_FILTERS: readonly EcosystemFilter[] = [
  'all',
  'python',
  'javascript',
  'rust',
  'system',
];

export interface DevCacheViewProps {
  snapshot: DevCacheSnapshotDTO | null;
  loading: boolean;
  error: string | null;
  platform: PlatformKind;
  onRescan: () => void | Promise<void>;
  onPreview: (snapshotID: string, itemIDs: string[]) => Promise<DevCachePreviewResultDTO | null>;
  onExecute: (snapshotID: string, itemIDs: string[]) => Promise<DevCacheExecuteResultDTO | null>;
  onRevealPath: (snapshotID: string, itemID: string) => void | Promise<void>;
  onAddRepoRoot: () => void | Promise<void>;
}

export function DevCacheView({
  snapshot,
  loading,
  error,
  platform,
  onRescan,
  onPreview,
  onExecute,
  onRevealPath,
  onAddRepoRoot,
}: DevCacheViewProps) {
  const { locale, t, translator } = useI18n();
  const [ecosystemFilter, setEcosystemFilter] = useState<EcosystemFilter>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<DevCachePreviewResultDTO | null>(null);
  const [executing, setExecuting] = useState(false);
  const [lastResult, setLastResult] = useState<DevCacheExecuteResultDTO | null>(null);

  const trashLabel = trashName(platform, locale);
  const revealTitle = revealActionTitle(platform, locale);

  // Reset selection and stale preview whenever snapshot changes.
  useEffect(() => {
    setSelectedIds(new Set());
    setPreviewOpen(false);
    setPreviewData(null);
    setPreviewLoading(false);
  }, [snapshot?.snapshotID]);

  const items = snapshot?.items ?? [];

  const readyCounts = useMemo(() => {
    let trashReady = 0;
    let pruneReady = 0;
    for (const item of items) {
      if (item.status !== 'ready') continue;
      if (item.actionKind === 'trashDirectory') trashReady += 1;
      else pruneReady += 1;
    }
    return { trashReady, pruneReady };
  }, [items]);

  const filteredGlobalItems = useMemo(() => {
    const matched = items.filter(
      (item) =>
        item.scope === 'globalCache' &&
        (ecosystemFilter === 'all' || item.ecosystem === ecosystemFilter),
    );
    // Keep actionable/non-empty caches prominent; place empty caches at the bottom.
    return [...matched].sort((a, b) => {
      const aEmpty = a.status === 'empty' ? 1 : 0;
      const bEmpty = b.status === 'empty' ? 1 : 0;
      return aEmpty - bEmpty;
    });
  }, [items, ecosystemFilter]);

  const filteredProjectItems = useMemo(
    () =>
      items.filter(
        (item) =>
          item.scope === 'projectBuild' &&
          (ecosystemFilter === 'all' || item.ecosystem === ecosystemFilter),
      ),
    [items, ecosystemFilter],
  );

  const visibleReadyIds = useMemo(() => {
    const ids: string[] = [];
    for (const item of filteredGlobalItems) {
      if (item.status === 'ready') ids.push(item.id);
    }
    for (const item of filteredProjectItems) {
      if (item.status === 'ready') ids.push(item.id);
    }
    return ids;
  }, [filteredGlobalItems, filteredProjectItems]);

  const allVisibleReadySelected =
    visibleReadyIds.length > 0 && visibleReadyIds.every((id) => selectedIds.has(id));

  const controlsBusy = loading || previewLoading || executing;

  const toggleItem = (id: string) => {
    if (controlsBusy) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    if (controlsBusy || visibleReadyIds.length === 0) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleReadySelected) {
        for (const id of visibleReadyIds) next.delete(id);
      } else {
        for (const id of visibleReadyIds) next.add(id);
      }
      return next;
    });
  };

  const openPreviewFor = async (itemIDs: string[]) => {
    if (!snapshot || itemIDs.length === 0 || controlsBusy) return;
    setPreviewOpen(true);
    setPreviewLoading(true);
    setPreviewData(null);
    try {
      const res = await onPreview(snapshot.snapshotID, itemIDs);
      if (res) {
        setPreviewData(res);
      } else {
        setPreviewOpen(false);
      }
    } catch {
      setPreviewOpen(false);
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleClosePreview = () => {
    if (executing) return;
    setPreviewOpen(false);
    setPreviewData(null);
  };

  const handleConfirmExecute = async () => {
    if (!previewData || executing || previewData.executableItems.length === 0) return;
    setExecuting(true);
    try {
      const targetIDs = previewData.executableItems.map((item) => item.id);
      const result = await onExecute(previewData.snapshotID, targetIDs);
      setPreviewOpen(false);
      setPreviewData(null);
      if (result) {
        setLastResult(result);
        setSelectedIds(new Set());
      }
    } catch {
      setPreviewOpen(false);
      setPreviewData(null);
    } finally {
      setExecuting(false);
    }
  };

  const resolveReason = (
    statusReason: string | undefined,
    statusMessage: DevCacheScanItemDTO['statusMessage'],
  ): string | undefined => {
    const fallback = statusMessage
      ? translator.resolveLocalizedMessage(statusMessage, '')
      : undefined;
    return localizeDevCacheStatusReason(statusReason, fallback || undefined, t);
  };

  const formatItemTitle = (item: {
    toolName: string;
    subLabelKey?: string;
    projectName?: string;
  }) => {
    if (item.projectName) {
      return item.projectName;
    }
    const sub = localizeDevCacheSubLabel(item.subLabelKey, t);
    return sub ? `${item.toolName} · ${sub}` : item.toolName;
  };

  const renderStatusBadge = (item: DevCacheScanItemDTO) => {
    if (item.status === 'ready') return null;
    const tone =
      item.status === 'empty'
        ? 'is-muted'
        : item.status === 'protected'
          ? 'is-risk'
          : 'is-warn';
    return (
      <span className={`devcache-badge ${tone}`}>
        {t(`devCache.status.${item.status}`)}
      </span>
    );
  };

  const renderRow = (item: DevCacheScanItemDTO) => {
    const isReady = item.status === 'ready';
    const isEmpty = item.status === 'empty';
    const isSelected = selectedIds.has(item.id);
    const subLabel = localizeDevCacheSubLabel(item.subLabelKey, t);
    const reason = isReady ? undefined : resolveReason(item.statusReason, item.statusMessage);
    const displayName = item.scope === 'projectBuild' && item.projectName
      ? item.projectName
      : item.toolName;

    return (
      <div
        key={item.id}
        className={`devcache-row ${isSelected ? 'is-selected' : ''} ${!isReady ? 'is-disabled' : ''} ${isEmpty ? 'is-empty' : ''}`}
        data-testid={`devcache-row-${item.id}`}
      >
        <input
          type="checkbox"
          className="devcache-checkbox"
          data-testid={`devcache-check-${item.id}`}
          aria-label={formatItemTitle(item)}
          checked={isSelected}
          disabled={!isReady || controlsBusy}
          onChange={() => toggleItem(item.id)}
        />

        <div className="devcache-row-content">
          <div className="devcache-row-top">
            <div className="devcache-row-heading">
              <span className="devcache-row-name">{displayName}</span>
              {subLabel ? <span className="devcache-row-sublabel">{subLabel}</span> : null}
              <span className="devcache-badge">
                {t(`devCache.ecosystem.${item.ecosystem}`)}
              </span>
              <span
                className={`devcache-badge ${item.actionKind === 'cliPrune' ? 'is-prune' : 'is-trash'}`}
              >
                {item.actionKind === 'cliPrune'
                  ? t('devCache.action.cliPrune')
                  : t('devCache.action.trashDirectory', { trash: trashLabel })}
              </span>
              {renderStatusBadge(item)}
            </div>

            <div className="devcache-row-right">
              <div className="devcache-size-wrap">
                <span className="devcache-size mono-num">{formatBytes(item.sizeBytes)}</span>
                {item.sizeIsEstimate ? (
                  <span className="devcache-badge is-muted">
                    {t('devCache.sizeEstimateBadge')}
                  </span>
                ) : null}
              </div>

              <div className="devcache-row-actions">
                {snapshot ? (
                  <button
                    type="button"
                    className="devcache-icon-btn"
                    data-testid={`devcache-reveal-${item.id}`}
                    title={revealTitle}
                    aria-label={revealTitle}
                    onClick={() => void onRevealPath(snapshot.snapshotID, item.id)}
                  >
                    <FolderOpen size={14} />
                  </button>
                ) : null}
                {isReady ? (
                  <button
                    type="button"
                    className="btn-subtle-pill"
                    data-testid={`devcache-clean-single-${item.id}`}
                    disabled={controlsBusy}
                    onClick={() => void openPreviewFor([item.id])}
                  >
                    {t('devCache.cleanSingle')}
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          <div className="devcache-row-meta">
            <MiddleEllipsisPath
              className="devcache-row-path"
              path={abbreviatePath(item.cachePath, platform)}
              fullPath={item.cachePath}
            />
            {item.actionKind === 'cliPrune' && item.commandPreview ? (
              <span className="devcache-command-preview">
                <Terminal size={11} />
                <span>{t('devCache.commandPreviewLabel')}:</span>
                <code>{item.commandPreview}</code>
              </span>
            ) : null}
          </div>

          {reason ? (
            <div className="devcache-reason" data-testid={`devcache-reason-${item.id}`}>
              <AlertTriangle size={12} />
              <span>{reason}</span>
            </div>
          ) : null}
        </div>
      </div>
    );
  };

  const showProjectSection =
    filteredProjectItems.length > 0 ||
    ecosystemFilter === 'all' ||
    ecosystemFilter === 'rust';

  return (
    <div className="devcache-root" data-testid="devcache-view">
      <header className="devcache-header">
        <div className="devcache-header-top">
          <div className="devcache-title-group">
            <h1 className="devcache-title">{t('devCache.title')}</h1>
            <p className="devcache-subtitle">
              {t('devCache.subtitle', { trash: trashLabel })}
            </p>
          </div>
          <div className="devcache-header-actions">
            <button
              type="button"
              className="btn-subtle-pill"
              data-testid="devcache-rescan"
              disabled={loading || executing}
              onClick={() => void onRescan()}
            >
              <RefreshCw size={13} className={loading ? 'devcache-spin' : undefined} />
              <span>{loading ? t('devCache.rescanning') : t('devCache.rescan')}</span>
            </button>
          </div>
        </div>

        {snapshot ? (
          <div className="devcache-summary-grid">
            <div
              className="devcache-summary-card is-trash"
              data-testid="devcache-summary-trash"
            >
              <div className="devcache-summary-top">
                <span className="devcache-summary-label">
                  <Trash2 size={13} />
                  <span>{t('devCache.summary.trashableTitle', { trash: trashLabel })}</span>
                </span>
                <span className="devcache-summary-count">
                  {t('devCache.summary.readyCount', { count: readyCounts.trashReady })}
                </span>
              </div>
              <div className="devcache-summary-value mono-num">
                {formatBytes(snapshot.readyTrashBytes)}
              </div>
              <p className="devcache-summary-hint">
                {t('devCache.summary.trashableHint', { trash: trashLabel })}
              </p>
            </div>

            <div
              className="devcache-summary-card is-prune"
              data-testid="devcache-summary-prune"
            >
              <div className="devcache-summary-top">
                <span className="devcache-summary-label">
                  <Terminal size={13} />
                  <span>{t('devCache.summary.pruneTitle')}</span>
                </span>
                <span className="devcache-summary-count">
                  {t('devCache.summary.readyCount', { count: readyCounts.pruneReady })}
                </span>
              </div>
              <div className="devcache-summary-value mono-num">
                {formatBytes(snapshot.readyPruneTotalBytes)}
              </div>
              <p className="devcache-summary-hint">{t('devCache.summary.pruneHint')}</p>
            </div>
          </div>
        ) : null}

        {snapshot ? (
          <div className="devcache-toolbar">
            <div
              className="devcache-filter-group"
              role="group"
              aria-label={t('devCache.filter.ariaLabel')}
            >
              {ECOSYSTEM_FILTERS.map((eco) => (
                <button
                  key={eco}
                  type="button"
                  className={`devcache-filter-btn ${ecosystemFilter === eco ? 'is-active' : ''}`}
                  data-testid={`devcache-filter-${eco}`}
                  aria-pressed={ecosystemFilter === eco}
                  onClick={() => setEcosystemFilter(eco)}
                >
                  {t(`devCache.filter.${eco}`)}
                </button>
              ))}
            </div>

            <div className="devcache-batch-actions">
              <button
                type="button"
                className="btn-subtle-pill"
                data-testid="devcache-select-all"
                disabled={controlsBusy || visibleReadyIds.length === 0}
                onClick={toggleSelectAllVisible}
              >
                {allVisibleReadySelected
                  ? t('devCache.deselectAll')
                  : t('devCache.selectAllReady')}
              </button>

              {selectedIds.size > 0 ? (
                <span className="devcache-selected-count">
                  {t('devCache.selectedCount', { count: selectedIds.size })}
                </span>
              ) : null}

              <button
                type="button"
                className="devcache-clean-btn"
                data-testid="devcache-clean-selected"
                disabled={controlsBusy || selectedIds.size === 0}
                onClick={() => void openPreviewFor(Array.from(selectedIds))}
              >
                {executing
                  ? t('devCache.cleaning')
                  : t('devCache.cleanSelected', { count: selectedIds.size })}
              </button>
            </div>
          </div>
        ) : null}
      </header>

      <div className="devcache-body">
        {error ? (
          <div className="devcache-banner is-error" role="alert" data-testid="devcache-error-banner">
            <div className="devcache-banner-head">
              <div className="devcache-banner-title-wrap">
                <AlertTriangle size={15} />
                <h2 className="devcache-banner-title">{t('devCache.errorTitle')}</h2>
              </div>
              <button
                type="button"
                className="btn-subtle-pill"
                onClick={() => void onRescan()}
                disabled={loading}
              >
                {t('common.retry')}
              </button>
            </div>
            <p className="devcache-banner-summary">{error}</p>
          </div>
        ) : null}

        {lastResult ? (
          <div className="devcache-banner is-result" data-testid="devcache-result-banner">
            <div className="devcache-banner-head">
              <div className="devcache-banner-title-wrap">
                <CheckCircle2 size={15} />
                <h2 className="devcache-banner-title">
                  {t('devCache.result.title', {
                    size: formatBytes(lastResult.totalFreedBytes),
                  })}
                </h2>
              </div>
              <button
                type="button"
                className="btn-subtle-pill"
                data-testid="devcache-result-dismiss"
                onClick={() => setLastResult(null)}
              >
                <X size={12} />
                <span>{t('devCache.result.dismiss')}</span>
              </button>
            </div>
            <p className="devcache-banner-summary">
              {t('devCache.result.summary', {
                succeeded: lastResult.succeededCount,
                blocked: lastResult.blockedCount,
                failed: lastResult.failedCount,
              })}
            </p>
            {lastResult.results.length > 0 ? (
              <ul className="devcache-result-list">
                {lastResult.results.map((item) => {
                  const reason =
                    item.status !== 'succeeded'
                      ? resolveReason(item.statusReason, item.messageDetail)
                      : undefined;
                  return (
                    <li key={item.id} className="devcache-result-item">
                      <div className="devcache-result-item-main">
                        <span className="devcache-result-item-name">
                          {formatItemTitle(item)}
                        </span>
                        {reason ? (
                          <span className="devcache-result-item-reason">{reason}</span>
                        ) : null}
                      </div>
                      <span
                        className={`devcache-badge ${
                          item.status === 'succeeded'
                            ? 'is-trash'
                            : item.status === 'blocked'
                              ? 'is-warn'
                              : 'is-risk'
                        }`}
                      >
                        {item.status === 'succeeded'
                          ? t('devCache.result.statusSucceeded', {
                              size: formatBytes(item.freedBytes),
                            })
                          : item.status === 'blocked'
                            ? t('devCache.result.statusBlocked')
                            : t('devCache.result.statusFailed')}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        ) : null}

        {loading && !snapshot ? (
          <div className="devcache-loading-stage" data-testid="devcache-loading">
            <RefreshCw size={20} className="devcache-spin" />
            <span>{t('devCache.loading')}</span>
          </div>
        ) : snapshot ? (
          <>
            <section className="devcache-section" data-testid="devcache-global-section">
              <div className="devcache-section-header">
                <div className="devcache-section-title-row">
                  <h2 className="devcache-section-title">{t('devCache.section.globalTitle')}</h2>
                  <span className="devcache-section-count">
                    {t('devCache.section.globalCount', { count: filteredGlobalItems.length })}
                  </span>
                </div>
              </div>

              {filteredGlobalItems.length > 0 ? (
                <div className="devcache-list">
                  {filteredGlobalItems.map(renderRow)}
                </div>
              ) : (
                <div className="devcache-empty-card">
                  <p className="devcache-empty-hint">{t('devCache.empty.global')}</p>
                </div>
              )}
            </section>

            {showProjectSection ? (
              <section className="devcache-section" data-testid="devcache-project-section">
                <div className="devcache-section-header">
                  <div className="devcache-section-title-row">
                    <h2 className="devcache-section-title">{t('devCache.section.projectTitle')}</h2>
                    <span className="devcache-section-count">
                      {t('devCache.section.projectCount', { count: filteredProjectItems.length })}
                    </span>
                  </div>
                </div>

                {snapshot.configuredRepoRootCount === 0 ? (
                  <div className="devcache-empty-card" data-testid="devcache-project-no-roots">
                    <h3 className="devcache-empty-title">
                      {t('devCache.empty.projectNoRootsTitle')}
                    </h3>
                    <p className="devcache-empty-hint">
                      {t('devCache.empty.projectNoRootsHint', { trash: trashLabel })}
                    </p>
                    <button
                      type="button"
                      className="btn-subtle-pill"
                      data-testid="devcache-add-repo-root"
                      onClick={() => void onAddRepoRoot()}
                    >
                      <FolderPlus size={14} />
                      <span>{t('devCache.empty.projectAddRootCta')}</span>
                    </button>
                  </div>
                ) : filteredProjectItems.length > 0 ? (
                  <div className="devcache-list">
                    {filteredProjectItems.map(renderRow)}
                  </div>
                ) : (
                  <div className="devcache-empty-card">
                    <p className="devcache-empty-hint">
                      {t('devCache.empty.projectNoneFound', {
                        count: snapshot.configuredRepoRootCount,
                      })}
                    </p>
                  </div>
                )}
              </section>
            ) : null}
          </>
        ) : !error ? (
          <div className="devcache-empty-card">
            <p className="devcache-empty-hint">{t('devCache.empty.all')}</p>
          </div>
        ) : null}
      </div>

      {previewOpen ? (
        <DevCachePreviewModal
          loading={previewLoading}
          preview={previewData}
          executing={executing}
          trashLabel={trashLabel}
          platform={platform}
          onCancel={handleClosePreview}
          onConfirm={() => void handleConfirmExecute()}
          resolveReason={resolveReason}
          formatItemTitle={formatItemTitle}
        />
      ) : null}
    </div>
  );
}

interface DevCachePreviewModalProps {
  loading: boolean;
  preview: DevCachePreviewResultDTO | null;
  executing: boolean;
  trashLabel: string;
  platform: PlatformKind;
  onCancel: () => void;
  onConfirm: () => void;
  resolveReason: (
    statusReason: string | undefined,
    statusMessage: DevCachePreviewItemDTO['statusMessage'],
  ) => string | undefined;
  formatItemTitle: (item: {
    toolName: string;
    subLabelKey?: string;
    projectName?: string;
  }) => string;
}

function DevCachePreviewModal({
  loading,
  preview,
  executing,
  trashLabel,
  platform,
  onCancel,
  onConfirm,
  resolveReason,
  formatItemTitle,
}: DevCachePreviewModalProps) {
  const { t } = useI18n();

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !executing) {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [executing, onCancel]);

  const pruneItems = useMemo(
    () => (preview?.executableItems ?? []).filter((item) => item.actionKind === 'cliPrune'),
    [preview],
  );
  const trashItems = useMemo(
    () => (preview?.executableItems ?? []).filter((item) => item.actionKind === 'trashDirectory'),
    [preview],
  );
  const blockedItems = preview?.blockedItems ?? [];
  const executableCount = preview?.executableItems.length ?? 0;

  return (
    <div
      className="devcache-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="devcache-preview-title"
      data-testid="devcache-preview-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget && !executing) {
          onCancel();
        }
      }}
    >
      <div className="devcache-modal-dialog">
        <h3 id="devcache-preview-title" className="devcache-modal-title">
          {t('devCache.preview.title')}
        </h3>

        {loading || !preview ? (
          <div className="devcache-modal-loading">
            <RefreshCw size={15} className="devcache-spin" />
            <span>{t('devCache.preview.loading')}</span>
          </div>
        ) : (
          <>
            {pruneItems.length > 0 ? (
              <div
                className="devcache-modal-section is-prune"
                data-testid="devcache-preview-prune-section"
              >
                <h4 className="devcache-modal-section-title">
                  <Terminal size={14} />
                  <span>
                    {t('devCache.preview.pruneSectionTitle', { count: pruneItems.length })}
                  </span>
                </h4>
                <p className="devcache-modal-hint">
                  {t('devCache.preview.pruneSectionHint', {
                    trash: trashLabel,
                    size: formatBytes(preview.pruneTotalBytes),
                  })}
                </p>
                <ul className="devcache-modal-list">
                  {pruneItems.map((item) => (
                    <li key={item.id} className="devcache-modal-item">
                      <div className="devcache-modal-item-main">
                        <span className="devcache-modal-item-name">
                          {formatItemTitle(item)}
                        </span>
                        {item.commandPreview ? (
                          <code className="devcache-modal-item-sub">{item.commandPreview}</code>
                        ) : null}
                      </div>
                      <span className="devcache-modal-item-size mono-num">
                        {formatBytes(item.sizeBytes)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {trashItems.length > 0 ? (
              <div
                className="devcache-modal-section is-trash"
                data-testid="devcache-preview-trash-section"
              >
                <h4 className="devcache-modal-section-title">
                  <Trash2 size={14} />
                  <span>
                    {t('devCache.preview.trashSectionTitle', {
                      trash: trashLabel,
                      count: trashItems.length,
                      size: formatBytes(preview.trashBytes),
                    })}
                  </span>
                </h4>
                <p className="devcache-modal-hint">
                  {t('devCache.preview.trashSectionHint', { trash: trashLabel })}
                </p>
                <ul className="devcache-modal-list">
                  {trashItems.map((item) => (
                    <li key={item.id} className="devcache-modal-item">
                      <div className="devcache-modal-item-main">
                        <span className="devcache-modal-item-name">
                          {formatItemTitle(item)}
                        </span>
                        <span className="devcache-modal-item-sub mono-path">
                          {abbreviatePath(item.cachePath, platform)}
                        </span>
                      </div>
                      <span className="devcache-modal-item-size mono-num">
                        {formatBytes(item.sizeBytes)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {blockedItems.length > 0 ? (
              <div
                className="devcache-modal-section is-blocked"
                data-testid="devcache-preview-blocked-section"
              >
                <h4 className="devcache-modal-section-title">
                  <AlertTriangle size={14} />
                  <span>
                    {t('devCache.preview.blockedSectionTitle', {
                      count: blockedItems.length,
                    })}
                  </span>
                </h4>
                <ul className="devcache-modal-list">
                  {blockedItems.map((item) => {
                    const reason = resolveReason(item.statusReason, item.statusMessage);
                    return (
                      <li key={item.id} className="devcache-modal-item">
                        <span className="devcache-modal-item-name">
                          {formatItemTitle(item)}
                        </span>
                        {reason ? (
                          <span className="devcache-modal-item-sub">{reason}</span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}

            {executableCount === 0 ? (
              <p className="devcache-modal-hint">{t('devCache.preview.nothingExecutable')}</p>
            ) : null}
          </>
        )}

        <div className="devcache-modal-actions">
          <button
            type="button"
            className="btn-subtle-pill"
            data-testid="devcache-preview-cancel"
            onClick={onCancel}
            disabled={executing}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="devcache-modal-confirm"
            data-testid="devcache-preview-confirm"
            onClick={onConfirm}
            disabled={loading || executing || executableCount === 0}
          >
            {executing
              ? t('devCache.preview.executingAction')
              : t('devCache.preview.confirmAction', { count: executableCount })}
          </button>
        </div>
      </div>
    </div>
  );
}
