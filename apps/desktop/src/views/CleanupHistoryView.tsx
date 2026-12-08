import { ChevronLeft, ChevronRight, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { localizeClientName, useI18n } from '../i18n';
import type { MessageKey } from '../i18n';
import {
  formatBytes,
  formatDateTime,
  formatFullDate,
  formatShortMonthDay,
  trashName,
} from '../lib/format';
import {
  addLocalDays,
  paginateRecentRecords,
  summarizeCleanupHistory,
  TREND_RANGE_OPTIONS,
} from '../lib/historyAnalytics';
import type { CleanupTrendMetricMode, CleanupTrendPoint, CleanupTrendRange } from '../lib/historyAnalytics';
import { clientAccentById, RECOMMENDATION_FILL, RECOMMENDATION_TEXT } from '../lib/theme';
import type { CleanupHistoryRecordDTO, PlatformKind } from '../rpc/types';
import { ClientLogo } from '../components/ClientLogo';
import { Presence } from '../components/Presence';
import { motionDuration } from '../lib/motion';

interface CleanupHistoryViewProps {
  visible: boolean;
  records: CleanupHistoryRecordDTO[];
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  onDeleteRecord: (id: string) => Promise<void>;
  onClearAll: () => Promise<void>;
}

export function CleanupHistoryView({
  visible,
  records,
  platform,
  effectiveTheme,
  onDeleteRecord,
  onClearAll,
}: CleanupHistoryViewProps) {
  const { t, locale } = useI18n();
  const [range, setRange] = useState<CleanupTrendRange>('days30');
  const [metricMode, setMetricMode] = useState<CleanupTrendMetricMode>('cumulative');
  const [recentPageNumber, setRecentPageNumber] = useState(1);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [leavingIds, setLeavingIds] = useState<Set<string>>(new Set());
  const [chartWidth, setChartWidth] = useState(760);
  const chartWrapRef = useRef<HTMLDivElement | null>(null);
  const exitTimersRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    if (!visible) return;
    const node = chartWrapRef.current;
    if (!node) return;
    const updateWidth = () => {
      const next = Math.round(node.clientWidth);
      if (next > 0) setChartWidth(next);
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      const next = Math.round(entry?.contentRect.width ?? node.clientWidth);
      if (next > 0) setChartWidth(next);
    });
    ro.observe(node);
    return () => ro.disconnect();
  }, [visible, records.length]);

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

  const summary = useMemo(() => summarizeCleanupHistory(records, range), [records, range]);
  const pagedRecent = useMemo(
    () => paginateRecentRecords(summary.recentRecords, recentPageNumber, 5),
    [summary.recentRecords, recentPageNumber]
  );

  useEffect(() => {
    setRecentPageNumber(1);
    setHoveredIndex(null);
  }, [range]);

  // 删除后不再出现在 records 里的记录，清理掉本地残留的退出标记。
  useEffect(() => {
    setLeavingIds((prev) => {
      if (prev.size === 0) return prev;
      const stillPresent = new Set(records.map((rec) => rec.id));
      const next = new Set([...prev].filter((id) => stillPresent.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [records]);

  // 先播放 motion-row-out 退场，再真正调用 onDeleteRecord。
  const handleDeleteRecord = useCallback(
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
        void Promise.resolve(onDeleteRecord(id)).catch(() => {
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
    [onDeleteRecord]
  );

  const tickIndices = useMemo(() => {
    const pts = summary.points;
    if (pts.length <= 1) return pts.map((_, i) => i);
    const maxTicks = chartWidth >= 900 ? 8 : chartWidth >= 640 ? 6 : 5;
    const desired = Math.min(maxTicks, pts.length);
    const out: number[] = [];
    for (let k = 0; k < desired; k += 1) {
      const idx = Math.round((k * (pts.length - 1)) / (desired - 1));
      if (!out.includes(idx)) out.push(idx);
    }
    return out;
  }, [chartWidth, summary.points]);

  if (!visible) return null;

  const trash = trashName(platform, locale);
  const rangeLabelKey = `history.range.${range}` as MessageKey;
  const rangeLabel = t(rangeLabelKey);
  const points = summary.points;

  // SVG chart dimensions (responsive to container width so the chart fills edge-to-edge)
  const width = Math.max(360, chartWidth);
  const height = 220;
  const padLeft = 64;
  const padRight = 20;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const metricValues = points.map((p) => (metricMode === 'cumulative' ? p.cumulativeFreedBytes : p.dailyFreedBytes));
  const rawMax = metricValues.reduce((m, v) => Math.max(m, v), 0);
  const yMax = rawMax > 0 ? rawMax * 1.12 : 1024;

  const xForIndex = (idx: number): number => {
    if (points.length <= 1) return padLeft + plotW / 2;
    return padLeft + (idx / (points.length - 1)) * plotW;
  };

  const yForValue = (val: number): number => {
    const ratio = Math.min(1, Math.max(0, val / yMax));
    return padTop + plotH * (1 - ratio);
  };

  const linePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xForIndex(i).toFixed(1)} ${yForValue(metricMode === 'cumulative' ? p.cumulativeFreedBytes : p.dailyFreedBytes).toFixed(1)}`)
    .join(' ');

  const areaPath =
    points.length > 0
      ? `${linePath} L ${xForIndex(points.length - 1).toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${xForIndex(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
      : '';

  const hoveredPoint: CleanupTrendPoint | null =
    hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < points.length ? points[hoveredIndex] : null;

  const handleSvgMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * width;
    const clamped = Math.max(padLeft, Math.min(padLeft + plotW, relX));
    if (points.length === 1) {
      setHoveredIndex(0);
      return;
    }
    const idx = Math.round(((clamped - padLeft) / plotW) * (points.length - 1));
    setHoveredIndex(Math.max(0, Math.min(points.length - 1, idx)));
  };

  const barWidth = points.length > 0 ? Math.max(4, Math.min(28, (plotW / points.length) * 0.62)) : 12;

  return (
    <div className="page-scroll" data-testid="cleanup-history-view">
      <div className="page-scroll-header history-header">
        <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>{t('history.title')}</h1>
        <span style={{ flex: 1 }} />

        <div className="segmented-track" role="tablist" aria-label={t('history.rangeAria')}>
          {TREND_RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`segmented-btn ${range === opt.id ? 'active' : ''}`}
              onClick={() => setRange(opt.id)}
              data-testid={`history-range-${opt.id}`}
            >
              {t(`history.range.${opt.id}` as MessageKey)}
            </button>
          ))}
        </div>

        {!summary.isEmpty && (
          <button
            type="button"
            className="toolbar-btn"
            onClick={() => setConfirmClearOpen(true)}
            data-testid="history-clear-btn"
          >
            <Trash2 size={13} />
            <span>{t('history.clearAll')}</span>
          </button>
        )}
      </div>

      <div className="history-content">
        <div
          className="glass-hero-card kpi-grid"
          style={range === 'allTime' ? { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } : undefined}
        >
          <div className="kpi-cell">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
              <span className="tier-dot" style={{ background: RECOMMENDATION_FILL.recommended }} />
              <span>{t('history.totalCleanedLabel')}</span>
            </div>
            <div className="mono-num" style={{ fontSize: 24, fontWeight: 700 }} data-testid="history-kpi-total">
              {formatBytes(summary.totalFreedBytes)}
            </div>
            <div className="mono-num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
              {summary.totalRuns > 0
                ? t('history.totalRunsMeta', {
                    count: summary.totalRuns,
                    runs: summary.totalRuns,
                    items: summary.totalTrashedItems,
                  })
                : t('history.noRecordsShort')}
            </div>
          </div>

          {range !== 'allTime' && (
            <div className="kpi-cell" data-testid="history-kpi-range">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
                <span className="tier-dot" style={{ background: 'var(--chart-2)' }} />
                <span>{t('history.rangeCleanedLabel', { range: rangeLabel })}</span>
              </div>
              <div className="mono-num" style={{ fontSize: 24, fontWeight: 700 }}>
                {formatBytes(summary.rangeFreedBytes)}
              </div>
              <div className="mono-num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                {summary.rangeRuns > 0
                  ? t('history.rangeRunsMeta', {
                      count: summary.rangeRuns,
                      runs: summary.rangeRuns,
                      items: summary.rangeTrashedItems,
                    })
                  : t('history.noRecordsInRange')}
              </div>
            </div>
          )}

          <div className="kpi-cell">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
              <span className="tier-dot" style={{ background: 'var(--chart-3)' }} />
              <span>{t('history.maxSingleRunLabel')}</span>
            </div>
            <div className="mono-num" style={{ fontSize: 24, fontWeight: 700 }}>
              {formatBytes(summary.largestSingleRunBytes)}
            </div>
            <div className="mono-num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
              {summary.totalRuns > 0
                ? t('history.averagePerRun', { size: formatBytes(summary.averagePerRunBytes) })
                : t('history.perRunHint')}
            </div>
          </div>
        </div>

        <div className="glass-card" style={{ padding: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
            <strong style={{ fontSize: 14 }}>{t('history.trendTitle')}</strong>
            {summary.usesWeeklyBuckets && (
              <span
                className="badge-pill"
                style={{ background: 'color-mix(in srgb, var(--fill-link) 14%, transparent)', color: 'var(--text-link)' }}
                data-testid="weekly-bucket-badge"
              >
                {t('history.weeklyHint')}
              </span>
            )}
            <span style={{ flex: 1 }} />
            <div className="segmented-track" role="tablist" aria-label={t('history.metricAria')}>
              <button
                type="button"
                className={`segmented-btn ${metricMode === 'cumulative' ? 'active' : ''}`}
                onClick={() => setMetricMode('cumulative')}
                data-testid="history-metric-cumulative"
              >
                {t('history.metricCumulative')}
              </button>
              <button
                type="button"
                className={`segmented-btn ${metricMode === 'daily' ? 'active' : ''}`}
                onClick={() => setMetricMode('daily')}
                data-testid="history-metric-daily"
              >
                {summary.usesWeeklyBuckets ? t('history.metricWeekly') : t('history.metricDaily')}
              </button>
            </div>
          </div>

          <div ref={chartWrapRef} style={{ position: 'relative', width: '100%' }}>
            {summary.isEmpty ? (
              <div style={{ height: 190, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)', gap: 4 }}>
                <strong>{t('history.empty')}</strong>
                <span style={{ fontSize: 12 }}>{t('history.emptyHint', { trash })}</span>
              </div>
            ) : (
              <>
                <svg
                  viewBox={`0 0 ${width} ${height}`}
                  preserveAspectRatio="none"
                  style={{ width: '100%', height, display: 'block' }}
                  onMouseMove={handleSvgMouseMove}
                  onMouseLeave={() => setHoveredIndex(null)}
                  data-testid="history-trend-chart"
                >
                  <defs>
                    <linearGradient id="historyAreaGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" style={{ stopColor: 'var(--chart-1)', stopOpacity: 0.34 }} />
                      <stop offset="100%" style={{ stopColor: 'var(--chart-1)', stopOpacity: 0.02 }} />
                    </linearGradient>
                  </defs>

                  {[0, 0.5, 1].map((frac) => {
                    const y = padTop + plotH * (1 - frac);
                    return (
                      <g key={frac}>
                        <line
                          x1={padLeft}
                          y1={y}
                          x2={padLeft + plotW}
                          y2={y}
                          stroke="var(--divider)"
                          strokeDasharray={frac === 0 ? undefined : '3 3'}
                        />
                        <text
                          x={padLeft - 8}
                          y={y + 4}
                          textAnchor="end"
                          fill="var(--text-tertiary)"
                          fontSize="10.5"
                          className="mono-num"
                        >
                          {formatBytes(yMax * frac)}
                        </text>
                      </g>
                    );
                  })}

                  <g
                    key={`${range}-${metricMode}`}
                    className="motion-view-enter history-chart-series"
                    style={{ transformOrigin: `0px ${padTop + plotH}px` }}
                    data-testid="history-trend-series"
                    data-series-key={`${range}-${metricMode}`}
                  >
                    {metricMode === 'cumulative' ? (
                      <>
                        <path className="history-chart-area" d={areaPath} fill="url(#historyAreaGrad)" />
                        <path className="history-chart-line" d={linePath} fill="none" style={{ stroke: 'var(--chart-1)' }} strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" />
                      </>
                    ) : (
                      points.map((pt, idx) => {
                        const cx = xForIndex(idx);
                        const y = yForValue(pt.dailyFreedBytes);
                        const barH = Math.max(0, padTop + plotH - y);
                        const isHovered = hoveredIndex === idx;
                        return (
                          <rect
                            key={pt.key}
                            className="history-chart-bar"
                            x={cx - barWidth / 2}
                            y={y}
                            width={barWidth}
                            height={barH}
                            rx={Math.min(4, barWidth / 2)}
                            style={{
                              fill: isHovered ? 'var(--chart-1)' : 'var(--chart-2)',
                              transformOrigin: `${cx}px ${padTop + plotH}px`,
                              animationDelay: `${Math.min(idx * 14, 180)}ms`,
                            }}
                            opacity={isHovered ? 1 : 0.82}
                          />
                        );
                      })
                    )}
                  </g>

                  {hoveredPoint && hoveredIndex !== null && (
                    <g>
                      <line
                        x1={xForIndex(hoveredIndex)}
                        y1={padTop}
                        x2={xForIndex(hoveredIndex)}
                        y2={padTop + plotH}
                        stroke="var(--text-tertiary)"
                        strokeDasharray="3 3"
                      />
                      <circle
                        cx={xForIndex(hoveredIndex)}
                        cy={yForValue(metricMode === 'cumulative' ? hoveredPoint.cumulativeFreedBytes : hoveredPoint.dailyFreedBytes)}
                        r="4.5"
                        style={{ fill: 'var(--chart-1)', stroke: 'var(--surface-2)' }}
                        strokeWidth="2"
                      />
                    </g>
                  )}

                  {tickIndices.map((idx) => (
                    <text
                      key={idx}
                      x={xForIndex(idx)}
                      y={height - 8}
                      textAnchor="middle"
                      fill="var(--text-tertiary)"
                      fontSize="10.5"
                      className="mono-num"
                    >
                      {formatShortMonthDay(points[idx].date, locale)}
                    </text>
                  ))}
                </svg>

                {hoveredPoint && (
                  <div
                    className="glass-card"
                    style={{
                      position: 'absolute',
                      top: 8,
                      right: 12,
                      padding: '8px 12px',
                      background: 'var(--surface-2)',
                      fontSize: 11.5,
                      pointerEvents: 'none',
                    }}
                  >
                    <div style={{ fontWeight: 600, marginBottom: 2 }}>
                      {summary.usesWeeklyBuckets
                        ? `${formatFullDate(hoveredPoint.date, locale)} ~ ${formatShortMonthDay(addLocalDays(hoveredPoint.date, 6), locale)}`
                        : formatFullDate(hoveredPoint.date, locale)}
                    </div>
                    <div className="mono-num">
                      {metricMode === 'cumulative'
                        ? t('history.tooltipCumulative', { size: formatBytes(hoveredPoint.cumulativeFreedBytes) })
                        : summary.usesWeeklyBuckets
                          ? t('history.tooltipWeekly', { size: formatBytes(hoveredPoint.dailyFreedBytes) })
                          : t('history.tooltipDaily', { size: formatBytes(hoveredPoint.dailyFreedBytes) })}
                    </div>
                    <div className="mono-num" style={{ color: 'var(--text-secondary)' }}>
                      {t('history.tooltipRuns', {
                        count: hoveredPoint.cleanupRuns,
                        runs: hoveredPoint.cleanupRuns,
                        items: hoveredPoint.trashedCount,
                      })}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {!summary.isEmpty && (
          <div className="history-bottom-grid">
            <div className="glass-card" style={{ padding: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 10 }}>
                <strong style={{ fontSize: 13.5 }}>{t('history.clientRankTitle')}</strong>
                <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{rangeLabel}</span>
              </div>

              {summary.topClients.length === 0 ? (
                <div style={{ padding: 14, textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12 }}>
                  {t('history.noClientStats')}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="history-client-ranking">
                  {summary.topClients.slice(0, 8).map((client) => {
                    const tint = clientAccentById(client.clientId);
                    const localizedName = localizeClientName(client.clientId, client.clientName, t, locale);
                    return (
                      <div key={client.clientId} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <ClientLogo clientId={client.clientId} effectiveTheme={effectiveTheme} size={18} />
                          <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 }}>
                            {localizedName}
                          </span>
                          <span className="mono-num" style={{ fontWeight: 600, fontSize: 12 }}>
                            {formatBytes(client.totalFreedBytes)}
                          </span>
                          <span className="mono-num" style={{ fontSize: 11, color: 'var(--text-tertiary)', width: 32, textAlign: 'right' }}>
                            {Math.round(client.share * 100)}%
                          </span>
                        </div>
                        <div className="disk-bar-track" style={{ height: 4 }}>
                          <div
                            className="history-rank-bar-fill"
                            style={{
                              height: '100%',
                              width: '100%',
                              transform: `scaleX(${Math.max(0.04, Math.min(1, client.share))})`,
                              borderRadius: 999,
                              background: tint,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="glass-card" style={{ padding: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <strong style={{ fontSize: 13.5 }}>{t('history.recentTitle')}</strong>
                {pagedRecent.totalPages > 1 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
                    <button
                      type="button"
                      className="row-action-btn"
                      disabled={pagedRecent.page <= 1}
                      onClick={() => setRecentPageNumber((p) => Math.max(1, p - 1))}
                      aria-label={t('history.prevPageAria')}
                    >
                      <ChevronLeft size={13} />
                    </button>
                    <span className="mono-num">
                      {pagedRecent.page} / {pagedRecent.totalPages}
                    </span>
                    <button
                      type="button"
                      className="row-action-btn"
                      disabled={pagedRecent.page >= pagedRecent.totalPages}
                      onClick={() => setRecentPageNumber((p) => Math.min(pagedRecent.totalPages, p + 1))}
                      aria-label={t('history.nextPageAria')}
                    >
                      <ChevronRight size={13} />
                    </button>
                  </div>
                )}
              </div>

              {pagedRecent.slice.length === 0 ? (
                <div style={{ padding: 16, textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 12 }}>
                  {t('history.emptyInRange')}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column' }} data-testid="history-recent-list">
                  {pagedRecent.slice.map((rec, idx) => (
                    <div
                      key={rec.id}
                      className="row-exit-item"
                      data-state={leavingIds.has(rec.id) ? 'closed' : 'open'}
                      data-testid="history-recent-row"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: '10px 4px',
                        borderBottom: idx < pagedRecent.slice.length - 1 ? '1px solid var(--divider)' : 'none',
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className="mono-num" style={{ fontWeight: 700, color: RECOMMENDATION_TEXT.recommended }}>
                            {formatBytes(rec.freedBytes)}
                          </span>
                          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                            {t('common.itemsCount', { count: rec.trashedCount })}
                          </span>
                          {rec.kind === 'uninstall' && (
                            <span
                              style={{
                                fontSize: 10.5,
                                fontWeight: 600,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: 'var(--surface-selected-risk)',
                                color: RECOMMENDATION_TEXT.notRecommended,
                              }}
                              data-testid="history-uninstall-badge"
                            >
                              {t('history.uninstallBadge')}
                            </span>
                          )}
                          {rec.kind === 'devCache' && (
                            <span
                              style={{
                                fontSize: 10.5,
                                fontWeight: 600,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: 'color-mix(in srgb, var(--fill-link) 14%, transparent)',
                                color: 'var(--text-link)',
                              }}
                              data-testid="history-devcache-badge"
                            >
                              {t('history.kind.devCache')}
                            </span>
                          )}
                          <span className="mono-num" style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                            {formatDateTime(rec.timestamp, locale)}
                          </span>
                        </div>
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--text-secondary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            marginTop: 2,
                          }}
                        >
                          {rec.clientBreakdown
                            .map((c) => localizeClientName(c.clientID, c.clientName, t, locale))
                            .join(' · ') || rec.sampleItemNames.join(locale === 'zh-CN' ? '、' : ', ')}
                        </div>
                        {rec.sessionGuard &&
                          (rec.sessionGuard.guardedActiveSessionCount > 0 ||
                            rec.sessionGuard.overriddenActiveSessionCount > 0 ||
                            rec.sessionGuard.runningLockBlockedCount > 0) && (
                          <div
                            style={{
                              fontSize: 11,
                              color: 'var(--text-tertiary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              marginTop: 2,
                            }}
                            data-testid="history-session-guard-line"
                          >
                            {[
                              rec.sessionGuard.guardedActiveSessionCount > 0
                                ? t('history.sessionGuard.guarded', { count: rec.sessionGuard.guardedActiveSessionCount })
                                : null,
                              rec.sessionGuard.overriddenActiveSessionCount > 0
                                ? t('history.sessionGuard.overridden', { count: rec.sessionGuard.overriddenActiveSessionCount })
                                : null,
                              rec.sessionGuard.runningLockBlockedCount > 0
                                ? t('history.sessionGuard.runningLocks', { count: rec.sessionGuard.runningLockBlockedCount })
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        className="row-action-btn"
                        title={t('history.deleteRecordTitle', { trash })}
                        aria-label={t('history.deleteRecordAria')}
                        onClick={() => handleDeleteRecord(rec.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <Presence present={confirmClearOpen}>
        <div className="modal-backdrop motion-modal-backdrop" onClick={() => setConfirmClearOpen(false)}>
          <div className="modal-panel motion-modal-panel" style={{ maxWidth: 400 }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: 0, fontSize: 16 }}>{t('history.clearDialogTitle')}</h3>
            <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 13 }}>
              {t('history.clearDialogBody', { trash })}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn-subtle-pill" onClick={() => setConfirmClearOpen(false)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-glow-danger"
                onClick={() => {
                  clearPendingExitTimers();
                  setLeavingIds(new Set());
                  setConfirmClearOpen(false);
                  void onClearAll();
                }}
                data-testid="confirm-clear-history-btn"
              >
                {t('history.clearDialogConfirm')}
              </button>
            </div>
          </div>
        </div>
      </Presence>
    </div>
  );
}
