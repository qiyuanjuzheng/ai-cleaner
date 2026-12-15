import { AlertTriangle, CheckCircle2, Loader2, Trash2, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { useI18n } from '../i18n';
import { formatBytes, trashName } from '../lib/format';
import { RECOMMENDATION_FILL, RECOMMENDATION_TEXT } from '../lib/theme';
import type { CleanupResultDTO, PlatformKind, SelectionSummaryDTO } from '../rpc/types';
import { ParticleBurst } from './CelebrationBurst';
import type { CelebrationComponent } from './CelebrationBurst';
import { CountUp, formatCount } from './CountUp';
import { Presence, useRetainedValue } from './Presence';

/** 清理完成提示条自动消失时长（毫秒）。 */
export const CLEANUP_RESULT_AUTO_DISMISS_MS = 10_000;

interface BottomActionBarProps {
  visible: boolean;
  selection: SelectionSummaryDTO;
  isScanning: boolean;
  isCleaning: boolean;
  lastCleanupResult: CleanupResultDTO | null;
  celebrationKey: number;
  /** 清理成功的庆祝效果（替换点，见 CelebrationBurst.tsx），默认粒子迸发。 */
  celebration?: CelebrationComponent;
  platform: PlatformKind;
  onClearSelection: () => void;
  onRequestTrash: () => void;
  onDismissResult: () => void;
  onOpenHistory: () => void;
}

export function BottomActionBar({
  visible,
  selection,
  isScanning,
  isCleaning,
  lastCleanupResult,
  celebrationKey,
  celebration: Celebration = ParticleBurst,
  platform,
  onClearSelection,
  onRequestTrash,
  onDismissResult,
  onOpenHistory,
}: BottomActionBarProps) {
  const { locale, t, localizeItem, localizeFailureReason } = useI18n();
  const [showFailureDetails, setShowFailureDetails] = useState(false);
  const [resultHovered, setResultHovered] = useState(false);
  const layerRef = useRef<HTMLDivElement | null>(null);
  useDockHeight(layerRef);

  const hasSelection = selection.selectedCount > 0;
  const resultPresent = visible && lastCleanupResult !== null;
  const selectionPresent = visible && hasSelection;

  // 新的清理结果出现时复位详情弹层状态。
  useEffect(() => {
    setShowFailureDetails(false);
    setResultHovered(false);
  }, [lastCleanupResult]);

  // 清理完成提示条 10 秒后自动消失；悬停或展开失败详情时暂停计时。
  const onDismissResultRef = useRef(onDismissResult);
  onDismissResultRef.current = onDismissResult;
  useEffect(() => {
    if (!resultPresent || showFailureDetails || resultHovered) return;
    const timer = window.setTimeout(() => {
      onDismissResultRef.current();
    }, CLEANUP_RESULT_AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [resultPresent, lastCleanupResult, showFailureDetails, resultHovered]);
  // 关闭时数据已清空（结果被关闭、选择被清空）；退出动画期间继续显示最后的内容（需求 9.6、9.12）。
  const shownResult = useRetainedValue(resultPresent ? lastCleanupResult : null);
  const shownSelection = useRetainedValue(selectionPresent ? selection : null);

  const trash = trashName(platform, locale);
  const hasFailures = Boolean(
    shownResult && (shownResult.skippedProtectedItems.length > 0 || shownResult.failedItems.length > 0)
  );
  const isPureSuccess = Boolean(shownResult && !hasFailures && shownResult.trashedCount > 0);

  return (
    <div ref={layerRef} className="bottom-dock-layer" data-testid="bottom-dock-layer">
      <Presence present={resultPresent}>
      {shownResult && (
        <div
          className="floating-pill motion-dock"
          style={{
            paddingRight: 12,
            borderColor: isPureSuccess
              ? 'color-mix(in srgb, var(--fill-recommended) 42%, transparent)'
              : 'color-mix(in srgb, var(--fill-review) 45%, transparent)',
          }}
          onMouseEnter={() => setResultHovered(true)}
          onMouseLeave={() => setResultHovered(false)}
          data-testid="cleanup-result-pill"
        >
          {isPureSuccess && celebrationKey > 0 && <Celebration key={celebrationKey} burstKey={celebrationKey} />}

          {isPureSuccess ? (
            <CheckCircle2 size={17} style={{ color: RECOMMENDATION_TEXT.recommended, flexShrink: 0 }} />
          ) : (
            <AlertTriangle size={17} style={{ color: RECOMMENDATION_TEXT.reviewSuggested, flexShrink: 0 }} />
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {shownResult.trashedCount > 0 ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                <span style={{ fontWeight: 600 }}>{t('bottomBar.trashedPrefix', { trash })}</span>
                <span
                  className="mono-num"
                  style={{
                    fontWeight: 700,
                    color: isPureSuccess
                      ? RECOMMENDATION_TEXT.recommended
                      : RECOMMENDATION_TEXT.reviewSuggested,
                  }}
                >
                  {formatBytes(shownResult.freedBytes)}
                </span>
                <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                  {t('bottomBar.trashedCountParens', { count: shownResult.trashedCount })}
                </span>
                <button
                  type="button"
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--text-link)',
                    fontWeight: 600,
                    fontSize: 12,
                    padding: 0,
                  }}
                  onClick={() => {
                    onDismissResult();
                    onOpenHistory();
                  }}
                >
                  {t('bottomBar.viewHistory')}
                </button>
              </div>
            ) : (
              <span style={{ fontWeight: 600, fontSize: 12.5 }}>{t('bottomBar.notTrashed', { trash })}</span>
            )}

            {shownResult.skippedProtectedItems.length > 0 && (
              <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {t('bottomBar.skippedProtected', { count: shownResult.skippedProtectedItems.length })}
              </span>
            )}
            {shownResult.failedItems.length > 0 && (
              <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {t('bottomBar.failedSummary', {
                  count: shownResult.failedItems.length,
                  reason: localizeFailureReason(shownResult.failedItems[0], platform),
                })}
              </span>
            )}
          </div>

          {hasFailures && (
            <button
              type="button"
              className="btn-subtle-pill"
              style={{ height: 24, fontSize: 11 }}
              onClick={() => setShowFailureDetails((v) => !v)}
            >
              {t('bottomBar.viewDetails')}
            </button>
          )}

          <button
            type="button"
            className="row-action-btn"
            onClick={() => {
              setShowFailureDetails(false);
              onDismissResult();
            }}
            aria-label={t('bottomBar.dismissAria')}
          >
            <X size={13} />
          </button>

          <Presence present={showFailureDetails && hasFailures}>
            <div
              className="glass-card motion-popover"
              style={
                {
                  position: 'absolute',
                  bottom: 'calc(100% + 10px)',
                  right: 0,
                  width: 360,
                  maxHeight: 240,
                  overflowY: 'auto',
                  padding: 14,
                  background: 'var(--surface-2)',
                  boxShadow: 'var(--shadow-elevated)',
                  '--motion-origin': 'bottom right',
                } as CSSProperties
              }
            >
              <div style={{ fontWeight: 700, marginBottom: 8 }}>{t('bottomBar.notTrashedTitle', { trash })}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {[...shownResult.skippedProtectedItems, ...shownResult.failedItems].map((f, idx) => (
                  <div key={`${f.item.id}-${idx}`} style={{ fontSize: 12 }}>
                    <div style={{ fontWeight: 600 }}>{localizeItem(f.item).preferredTitle}</div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: 11 }}>{localizeFailureReason(f, platform)}</div>
                  </div>
                ))}
              </div>
            </div>
          </Presence>
        </div>
      )}
      </Presence>

      <Presence present={selectionPresent}>
      {shownSelection && (() => {
        const hasRisk = shownSelection.hasNotRecommended;
        const hasReview = !hasRisk && Boolean(shownSelection.hasReviewSuggested);
        const dotColor = hasRisk
          ? RECOMMENDATION_FILL.notRecommended
          : hasReview
            ? RECOMMENDATION_FILL.reviewSuggested
            : RECOMMENDATION_FILL.recommended;
        const bytesColor = hasRisk || hasReview
          ? RECOMMENDATION_TEXT.reviewSuggested
          : RECOMMENDATION_TEXT.recommended;
        const actionClassName = hasRisk
          ? 'btn-glow-danger'
          : hasReview
            ? 'btn-glow-review'
            : 'btn-glow-primary';
        const actionLabel = isCleaning
          ? t('bottomBar.moving')
          : !hasRisk && !hasReview
            ? t('bottomBar.moveSafeToTrash', { trash })
            : t('bottomBar.moveToTrash', { trash });

        return (
          <div className="floating-pill motion-dock" data-testid="selection-dock">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                data-testid="selection-status-dot"
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  background: dotColor,
                  boxShadow: `0 0 8px ${dotColor}`,
                }}
              />
              <span className="mono-num selection-dock-count" style={{ fontWeight: 600 }}>
                {t('bottomBar.selectedPrefix')}{' '}
                <span className="selection-dock-count-num">
                  <CountUp value={shownSelection.selectedCount} format={formatCount} data-testid="selection-count" />
                </span>{' '}
                {t('bottomBar.selectedUnit', { count: shownSelection.selectedCount })}
              </span>

              {hasRisk && (
                <span
                  className="badge-pill"
                  style={{
                    background: 'color-mix(in srgb, var(--fill-risk) 18%, transparent)',
                    color: RECOMMENDATION_TEXT.notRecommended,
                  }}
                >
                  {t('bottomBar.hasRiskBadge')}
                </span>
              )}

              <span style={{ color: 'var(--text-tertiary)' }}>·</span>

              <span
                className="mono-num selection-dock-bytes"
                style={{
                  fontWeight: 700,
                  color: bytesColor,
                }}
              >
                <CountUp value={shownSelection.selectedBytes} data-testid="selection-bytes" />
              </span>
            </div>

            <span style={{ width: 1, height: 16, background: 'var(--divider)' }} />

            <button
              type="button"
              style={{
                border: 'none',
                background: 'transparent',
                color: 'var(--text-secondary)',
                fontSize: 12.5,
                padding: '4px 6px',
              }}
              disabled={isCleaning}
              onClick={onClearSelection}
              data-testid="clear-selection-btn"
            >
              {t('bottomBar.clearSelection')}
            </button>

            <button
              type="button"
              className={actionClassName}
              disabled={isCleaning || isScanning}
              onClick={onRequestTrash}
              data-testid="open-trash-confirm-btn"
            >
              {isCleaning ? <Loader2 size={14} className="spin-icon" /> : <Trash2 size={14} />}
              <span>{actionLabel}</span>
            </button>
          </div>
        );
      })()}
      </Presence>
    </div>
  );
}

/**
 * 测量 Dock 层自身高度并写入父元素（.detail-pane）的 `--dock-height`，
 * 列表据此设置底部留白 `calc(var(--dock-height, 0px) + 28px)`，最后一行不被遮挡（需求 11.7）。
 * 胶囊在退出动画期间仍挂载，高度保持不变；卸载后层内为空，高度回到 0。
 * 只写变量、不做动画（动效白名单禁止 padding/height 动画）。
 */
function useDockHeight(layerRef: { current: HTMLDivElement | null }) {
  useLayoutEffect(() => {
    const layer = layerRef.current;
    const host = layer?.parentElement;
    if (!layer || !host) return;
    let last = -1;
    const measure = () => {
      const height = Math.ceil(layer.offsetHeight);
      if (height === last) return;
      last = height;
      host.style.setProperty('--dock-height', `${height}px`);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return () => host.style.removeProperty('--dock-height');
    }
    const observer = new ResizeObserver(measure);
    observer.observe(layer);
    return () => {
      observer.disconnect();
      host.style.removeProperty('--dock-height');
    };
  }, [layerRef]);
}
