import { Copy, EyeOff, FolderOpen, RotateCcw, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { localizeClientName, useI18n } from '../i18n';
import {
  abbreviatePath,
  categoryDisplayName,
  formatDateTime,
  revealActionTitle,
} from '../lib/format';
import { motionDuration } from '../lib/motion';
import { CATEGORY_COLORS, EXCLUDED_ACCENT_TEXT } from '../lib/theme';
import type { ExcludedItemRecordDTO, PlatformKind } from '../rpc/types';
import { ClientLogo } from '../components/ClientLogo';

interface ExcludedItemsViewProps {
  visible: boolean;
  records: ExcludedItemRecordDTO[];
  statuses: Record<string, boolean>;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  onRestore: (id: string) => Promise<void>;
  onRestoreAll: () => Promise<void>;
  onReveal: (record: ExcludedItemRecordDTO) => void;
  onCopyPath: (path: string) => void;
}

export function ExcludedItemsView({
  visible,
  records,
  statuses,
  platform,
  effectiveTheme,
  onRestore,
  onRestoreAll,
  onReveal,
  onCopyPath,
}: ExcludedItemsViewProps) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState('');
  const [leavingIds, setLeavingIds] = useState<Set<string>>(new Set());
  const exitTimersRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  const clearPendingExitTimers = useCallback(() => {
    for (const timer of exitTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    exitTimersRef.current.clear();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPendingExitTimers();
    };
  }, [clearPendingExitTimers]);

  // 恢复后不再出现在 records 里的条目，清理掉本地残留的退出标记（需求 9.6）。
  useEffect(() => {
    setLeavingIds((prev) => {
      if (prev.size === 0) return prev;
      const stillPresent = new Set(records.map((rec) => rec.id));
      const next = new Set([...prev].filter((id) => stillPresent.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [records]);

  // 先播放 motion-row-out 退场，再真正调用 onRestore（需求 9.8）。
  const handleRestore = useCallback(
    (id: string) => {
      if (exitTimersRef.current.has(id)) return;
      setLeavingIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      const timer = window.setTimeout(() => {
        exitTimersRef.current.delete(id);
        void Promise.resolve(onRestore(id)).catch(() => {
          if (!mountedRef.current) return;
          setLeavingIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        });
      }, motionDuration('exit'));
      exitTimersRef.current.set(id, timer);
    },
    [onRestore]
  );

  const missingCount = useMemo(
    () => records.filter((rec) => statuses[rec.id] === false).length,
    [records, statuses]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return records;
    return records.filter((rec) => {
      const clientLabel = localizeClientName(rec.clientID, rec.clientName, t, locale);
      return (
        rec.displayName.toLowerCase().includes(q) ||
        rec.clientName.toLowerCase().includes(q) ||
        clientLabel.toLowerCase().includes(q) ||
        rec.normalizedPath.toLowerCase().includes(q) ||
        categoryDisplayName(rec.category, locale).toLowerCase().includes(q) ||
        (rec.sessionProjectName?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [records, search, locale, t]);

  if (!visible) return null;

  const subtitle =
    records.length === 0
      ? null
      : missingCount > 0
        ? t('excluded.subtitleWithMissing', { count: records.length, missing: missingCount })
        : t('excluded.subtitle', { count: records.length });

  return (
    <div className="page-scroll excluded-scroll" data-testid="excluded-items-view">
      <div className="page-scroll-header excluded-header">
        <div>
          <h1 style={{ margin: subtitle ? '0 0 2px' : 0, fontSize: 20, fontWeight: 700 }}>{t('excluded.title')}</h1>
          {subtitle && (
            <div className="mono-num" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {subtitle}
            </div>
          )}
        </div>

        <span style={{ flex: 1 }} />

        {records.length > 0 && (
          <div className="search-box">
            <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('excluded.searchPlaceholder')}
              aria-label={t('excluded.searchAria')}
            />
            {search && (
              <button
                type="button"
                style={{ border: 'none', background: 'transparent', padding: 0, color: 'var(--text-tertiary)' }}
                onClick={() => setSearch('')}
                aria-label={t('items.clearSearchAria')}
              >
                <X size={13} />
              </button>
            )}
          </div>
        )}

        {records.length > 1 && (
          <button
            type="button"
            className="btn-subtle-pill"
            style={{
              color: EXCLUDED_ACCENT_TEXT,
              borderColor: 'color-mix(in srgb, var(--fill-excluded) 36%, transparent)',
              background: 'color-mix(in srgb, var(--fill-excluded) 12%, transparent)',
            }}
            onClick={() => {
              clearPendingExitTimers();
              setLeavingIds(new Set());
              setSearch('');
              void onRestoreAll();
            }}
            data-testid="restore-all-excluded-btn"
          >
            <RotateCcw size={13} />
            <span>{t('excluded.restoreAll')}</span>
          </button>
        )}
      </div>

      {records.length === 0 ? (
        <div className="hero-center-stage" data-testid="excluded-empty-state">
          <div
            style={{
              width: 54,
              height: 54,
              borderRadius: '50%',
              background: 'color-mix(in srgb, var(--fill-excluded) 14%, transparent)',
              color: EXCLUDED_ACCENT_TEXT,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <EyeOff size={22} />
          </div>
          <h3 style={{ margin: 0 }}>{t('excluded.empty')}</h3>
          <p style={{ margin: 0, maxWidth: 400, textAlign: 'center', color: 'var(--text-secondary)' }}>
            {t('excluded.emptyHint')}
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="hero-center-stage">
          <h3 style={{ margin: 0 }}>{t('excluded.noMatches')}</h3>
          <button type="button" className="btn-glow-primary" onClick={() => setSearch('')}>
            {t('items.clearSearchAria')}
          </button>
        </div>
      ) : (
        <div style={{ padding: '0 20px 24px' }}>
          <div className="glass-card" style={{ overflow: 'hidden' }}>
            {filtered.map((rec, idx) => {
              const exists = statuses[rec.id] !== false;
              const catColor = CATEGORY_COLORS[rec.category];
              const clientLabel = localizeClientName(rec.clientID, rec.clientName, t, locale);
              return (
                <div
                  key={rec.id}
                  className="row-exit-item"
                  data-state={leavingIds.has(rec.id) ? 'closed' : 'open'}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '11px 14px',
                    borderBottom: idx < filtered.length - 1 ? '1px solid var(--divider)' : 'none',
                  }}
                  data-testid="excluded-row"
                >
                  <ClientLogo clientId={rec.clientID} effectiveTheme={effectiveTheme} size={20} />

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 600 }}>{rec.displayName}</span>
                      <span
                        className="badge-pill"
                        style={{
                          background: `color-mix(in srgb, ${catColor} 14%, transparent)`,
                          color: catColor,
                        }}
                      >
                        {rec.isProject ? t('excluded.projectBadge') : categoryDisplayName(rec.category, locale)}
                      </span>
                      <span className="badge-pill" style={{ background: 'var(--surface-muted)', color: 'var(--text-secondary)' }}>
                        {clientLabel}
                      </span>
                      {!exists && (
                        <span
                          className="badge-pill"
                          style={{ background: 'color-mix(in srgb, var(--fill-review) 16%, transparent)', color: 'var(--text-review)' }}
                        >
                          {t('excluded.missingBadge')}
                        </span>
                      )}
                    </div>
                    <div
                      className="mono-path"
                      style={{
                        fontSize: 11.5,
                        color: 'var(--text-secondary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        marginTop: 2,
                      }}
                    >
                      {t('excluded.excludedAtMeta', {
                        path: abbreviatePath(rec.normalizedPath, platform),
                        time: formatDateTime(rec.excludedAt, locale),
                      })}
                    </div>
                  </div>

                  {!rec.isProject && (
                    <button
                      type="button"
                      className="row-action-btn"
                      title={revealActionTitle(platform, locale)}
                      onClick={() => onReveal(rec)}
                    >
                      <FolderOpen size={14} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="row-action-btn"
                    title={t('items.row.copyFullPath')}
                    onClick={() => onCopyPath(rec.normalizedPath)}
                  >
                    <Copy size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn-subtle-pill"
                    style={{ height: 28, color: EXCLUDED_ACCENT_TEXT }}
                    onClick={() => handleRestore(rec.id)}
                    data-testid="restore-excluded-btn"
                  >
                    <RotateCcw size={12} />
                    <span>{t('excluded.restore')}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
