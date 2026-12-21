import { Check, Lock, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import { type CSSProperties, useMemo } from 'react';
import { CheckupDomainsGrid } from '../components/CheckupDomainsGrid';
import { ClientLogo } from '../components/ClientLogo';
import { CountUp } from '../components/CountUp';
import { SafeCleanModeSwitch } from '../components/SafeCleanModeSwitch';
import { useI18n } from '../i18n';
import { buildUnifiedCheckupSummary, type CheckupDomainId } from '../lib/checkupSummary';
import { formatBytes, trashName } from '../lib/format';
import {
  SAFE_BUCKET_ORDER,
  safeBucketDescriptionKey,
  safeBucketTitleKey,
  sumSafeBuckets,
} from '../lib/safeBuckets';
import { RECOMMENDATION_FILL, RECOMMENDATION_TEXT } from '../lib/theme';
import type {
  ClientSummaryDTO,
  DevCacheSnapshotDTO,
  InventoryListResponse,
  PlatformKind,
  ReportSummaryDTO,
  ScanCategory,
} from '../rpc/types';

export interface SafeCleanViewProps {
  reportSummary: ReportSummaryDTO;
  clients: ClientSummaryDTO[];
  enabledCategories: ReadonlySet<ScanCategory>;
  isScanning: boolean;
  isCleaning: boolean;
  platform: PlatformKind;
  effectiveTheme: 'light' | 'dark';
  onToggleCategory: (category: ScanCategory) => void;
  onStartSafeClean: () => void;
  onInspectBucket: (category: ScanCategory) => void;
  onInspectReviewSuggested: () => void;
  onSwitchToDetails: () => void;
  onRescan: () => void;
  devCacheSnapshot?: DevCacheSnapshotDTO | null;
  loadingDevCache?: boolean;
  devCacheError?: string | null;
  inventorySnapshot?: InventoryListResponse | null;
  loadingInventory?: boolean;
  inventoryError?: string | null;
  onOpenCheckupDomain?: (domain: CheckupDomainId) => void;
  onRetryCheckupDomain?: (domain: CheckupDomainId) => void;
}

export function SafeCleanView({
  reportSummary,
  clients,
  enabledCategories,
  isScanning,
  isCleaning,
  platform,
  effectiveTheme,
  onToggleCategory,
  onStartSafeClean,
  onInspectBucket,
  onInspectReviewSuggested,
  onSwitchToDetails,
  onRescan,
  devCacheSnapshot = null,
  loadingDevCache = false,
  devCacheError = null,
  inventorySnapshot = null,
  loadingInventory = false,
  inventoryError = null,
  onOpenCheckupDomain,
  onRetryCheckupDomain,
}: SafeCleanViewProps) {
  const { locale, t, localizeClientName } = useI18n();
  const isBusy = isScanning || isCleaning;
  const trash = trashName(platform, locale);
  const preservedSessionCount = reportSummary.preservedSessionCount ?? 0;

  const nonEmptyBuckets = useMemo(() => {
    const raw = (reportSummary.safeBuckets ?? []).filter((bucket) => bucket.itemCount > 0);
    return [...raw].sort((a, b) => {
      const idxA = SAFE_BUCKET_ORDER.indexOf(a.category);
      const idxB = SAFE_BUCKET_ORDER.indexOf(b.category);
      const rankA = idxA === -1 ? SAFE_BUCKET_ORDER.length : idxA;
      const rankB = idxB === -1 ? SAFE_BUCKET_ORDER.length : idxB;
      return rankA - rankB;
    });
  }, [reportSummary.safeBuckets]);

  const selectedSummary = useMemo(
    () => sumSafeBuckets(nonEmptyBuckets, enabledCategories),
    [nonEmptyBuckets, enabledCategories]
  );

  const checkupSummary = useMemo(
    () =>
      buildUnifiedCheckupSummary({
        aiSelectedBytes: selectedSummary.totalBytes,
        reportSummary,
        isMainScanning: isScanning,
        devCacheSnapshot,
        loadingDevCache,
        devCacheError,
        inventorySnapshot,
        loadingInventory,
        inventoryError,
      }),
    [
      selectedSummary.totalBytes,
      reportSummary,
      isScanning,
      devCacheSnapshot,
      loadingDevCache,
      devCacheError,
      inventorySnapshot,
      loadingInventory,
      inventoryError,
    ],
  );

  const clientById = useMemo(() => {
    const map = new Map<string, ClientSummaryDTO>();
    for (const client of clients) {
      map.set(client.id, client);
    }
    return map;
  }, [clients]);

  const isUnifiedMode = Boolean(onOpenCheckupDomain);
  const heroTotalBytes = isUnifiedMode
    ? checkupSummary.totalReclaimableBytes
    : selectedSummary.totalBytes;
  const hasAnyReclaimable = isUnifiedMode
    ? checkupSummary.totalReclaimableBytes > 0 || nonEmptyBuckets.length > 0 || checkupSummary.otherDomainsActionableCount > 0
    : nonEmptyBuckets.length > 0;

  const breakdownSegments = useMemo(() => {
    if (!isUnifiedMode) return [];
    const total = checkupSummary.totalReclaimableBytes;
    if (total <= 0) return [];
    const raw = [
      { id: 'ai' as const, label: t('checkup.hero.legend.ai', { size: formatBytes(selectedSummary.totalBytes) }), bytes: selectedSummary.totalBytes },
      ...checkupSummary.domains.map((d) => ({
        id: d.id,
        label: `${t(`checkup.domain.${d.id}.title`)} ${formatBytes(d.reclaimableBytes)}`,
        bytes: d.reclaimableBytes,
      })),
    ].filter((seg) => seg.bytes > 0);
    return raw.map((seg) => ({
      ...seg,
      pct: Math.max(3, (seg.bytes / total) * 100),
    }));
  }, [isUnifiedMode, checkupSummary, selectedSummary.totalBytes, t]);

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0px', minHeight: 0, minWidth: 0 }}
      data-testid="safe-clean-view"
    >
      <SafeCleanModeSwitch
        mode="safe"
        onChangeMode={(next) => {
          if (next === 'details') onSwitchToDetails();
        }}
      />

      <div className="safe-clean-page">
        {hasAnyReclaimable ? (
          <section className="safe-clean-hero" aria-label={isUnifiedMode ? t('checkup.hero.eyebrow') : t('safeClean.hero.eyebrow')}>
            <div className="safe-clean-hero-copy">
              <span className="safe-clean-hero-eyebrow">
                {isUnifiedMode ? t('checkup.hero.eyebrow') : t('safeClean.hero.eyebrow')}
              </span>
              <h1 className="safe-clean-hero-amount">
                <CountUp value={heroTotalBytes} data-testid="safe-clean-hero-amount" />
              </h1>
              <p className="safe-clean-hero-subtitle">
                {t('safeClean.hero.subtitle', {
                  clients: selectedSummary.clientIds.length,
                  count: selectedSummary.itemCount,
                  trash,
                })}
              </p>
              {breakdownSegments.length > 0 && (
                <div className="checkup-hero-breakdown" aria-label={t('checkup.hero.breakdownAria')} data-testid="checkup-hero-breakdown">
                  <div className="checkup-breakdown-bar">
                    {breakdownSegments.map((seg) => (
                      <span
                        key={seg.id}
                        className={`checkup-breakdown-seg is-${seg.id}`}
                        style={{ flexGrow: seg.pct }}
                        title={seg.label}
                      />
                    ))}
                  </div>
                  <div className="checkup-breakdown-legend">
                    {breakdownSegments.map((seg) => (
                      <span key={seg.id} className="checkup-legend-item">
                        <span className={`checkup-legend-dot is-${seg.id}`} aria-hidden="true" />
                        <span className="mono-num">{seg.label}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="safe-clean-hero-actions">
              {nonEmptyBuckets.length > 0 && (
                <button
                  type="button"
                  className="btn-glow-primary"
                  disabled={isBusy || selectedSummary.itemCount === 0}
                  onClick={onStartSafeClean}
                  data-testid="safe-clean-primary-btn"
                >
                  <Sparkles size={14} />
                  <span className="mono-num">
                    {isUnifiedMode
                      ? t('checkup.hero.aiCta', { size: formatBytes(selectedSummary.totalBytes) })
                      : t('safeClean.hero.cta', { size: formatBytes(selectedSummary.totalBytes) })}
                  </span>
                </button>
              )}
              {isUnifiedMode && (
                <button
                  type="button"
                  className="btn-subtle-pill"
                  disabled={isBusy}
                  onClick={onRescan}
                  data-testid="checkup-rescan-btn"
                >
                  <RefreshCw size={13} />
                  <span>{t('checkup.hero.rescan')}</span>
                </button>
              )}
            </div>
          </section>
        ) : (
          <section className="safe-clean-hero" data-testid="safe-clean-empty-hero">
            <div className="safe-clean-hero-copy">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: '50%',
                    background: 'var(--surface-selected-recommended)',
                    color: RECOMMENDATION_TEXT.recommended,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <ShieldCheck size={18} />
                </span>
                <h1 className="safe-clean-hero-amount" style={{ fontSize: 22 }}>
                  {t('safeClean.hero.cleanTitle')}
                </h1>
              </div>
              <p className="safe-clean-hero-subtitle">{t('safeClean.hero.cleanSubtitle')}</p>
            </div>
            <div className="safe-clean-hero-actions">
              <button
                type="button"
                className="btn-subtle-pill"
                disabled={isBusy}
                onClick={onRescan}
                data-testid="safe-clean-rescan-btn"
              >
                <RefreshCw size={13} />
                <span>{t('safeClean.hero.rescan')}</span>
              </button>
              <button
                type="button"
                className="btn-subtle-pill"
                onClick={onSwitchToDetails}
                data-testid="safe-clean-empty-details-btn"
              >
                <span>{t('safeClean.hero.viewDetails')}</span>
              </button>
            </div>
          </section>
        )}

        {onOpenCheckupDomain && (
          <CheckupDomainsGrid
            summary={checkupSummary}
            onOpenDomain={onOpenCheckupDomain}
            onRetryDomain={onRetryCheckupDomain}
          />
        )}

        {nonEmptyBuckets.length > 0 && (
          <section className="safe-clean-section" aria-label={t('safeClean.buckets.heading')}>
            <h2 className="safe-clean-section-heading">{t('safeClean.buckets.heading')}</h2>
            <div className="safe-bucket-list">
              {nonEmptyBuckets.map((bucket) => {
                const checked = enabledCategories.has(bucket.category);
                const title = t(safeBucketTitleKey(bucket.category));
                const previewClients = bucket.clientIds.slice(0, 3);
                const extraClientsCount = Math.max(0, bucket.clientIds.length - 3);
                return (
                  <div
                    key={bucket.category}
                    className={`safe-bucket-card ${checked ? 'is-selected' : ''}`}
                    data-testid={`safe-bucket-card-${bucket.category}`}
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={title}
                      className={`check-btn ${checked ? 'checked' : ''}`}
                      style={{ '--check-color': RECOMMENDATION_FILL.recommended } as CSSProperties}
                      disabled={isBusy}
                      onClick={() => onToggleCategory(bucket.category)}
                      data-testid={`safe-bucket-checkbox-${bucket.category}`}
                    >
                      {checked && <Check size={12} strokeWidth={3} />}
                    </button>

                    <div className="safe-bucket-main">
                      <div className="safe-bucket-title-row">
                        <span className="safe-bucket-title">{title}</span>
                      </div>
                      <div className="safe-bucket-desc">{t(safeBucketDescriptionKey(bucket.category))}</div>
                      {previewClients.length > 0 && (
                        <div className="safe-bucket-clients">
                          {previewClients.map((clientId) => {
                            const client = clientById.get(clientId);
                            const clientName = localizeClientName(clientId, client?.name ?? clientId);
                            return (
                              <span
                                key={clientId}
                                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                              >
                                <ClientLogo clientId={clientId} effectiveTheme={effectiveTheme} size={14} />
                                <span>{clientName}</span>
                              </span>
                            );
                          })}
                          {extraClientsCount > 0 && (
                            <span>{t('safeClean.bucket.clientsMore', { count: extraClientsCount })}</span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="safe-bucket-meta">
                      <span className="safe-bucket-size mono-num">{formatBytes(bucket.totalBytes)}</span>
                      <span className="safe-bucket-count mono-num">
                        {t('common.itemsCount', { count: bucket.itemCount })}
                      </span>
                      <button
                        type="button"
                        className="safe-bucket-link"
                        onClick={() => onInspectBucket(bucket.category)}
                        data-testid={`safe-bucket-inspect-${bucket.category}`}
                      >
                        {t('safeClean.bucket.viewItems')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        <section className="safe-promise-strip" data-testid="safe-promise-strip">
          <div className="safe-promise-header">
            <ShieldCheck size={15} />
            <span>{t('safeClean.promise.heading')}</span>
          </div>
          <ul className="safe-promise-list">
            <li className="safe-promise-item">
              <Lock size={13} style={{ color: RECOMMENDATION_TEXT.recommended, flexShrink: 0, marginTop: 2 }} />
              <span>
                {preservedSessionCount > 0
                  ? t('safeClean.promise.sessionsPreserved', { count: preservedSessionCount })
                  : t('safeClean.promise.sessionsUntouched')}
              </span>
            </li>
            <li className="safe-promise-item">
              <Lock size={13} style={{ color: RECOMMENDATION_TEXT.recommended, flexShrink: 0, marginTop: 2 }} />
              <span>{t('safeClean.promise.credentialsLocked')}</span>
            </li>
            <li className="safe-promise-item">
              <Lock size={13} style={{ color: RECOMMENDATION_TEXT.recommended, flexShrink: 0, marginTop: 2 }} />
              <span>{t('safeClean.promise.pluginsUntouched')}</span>
            </li>
          </ul>
        </section>

        {reportSummary.totalReviewSuggestedCount > 0 && (
          <section className="safe-review-callout" data-testid="safe-review-callout">
            <div className="safe-review-callout-copy">
              <span className="safe-review-callout-title">{t('safeClean.review.heading')}</span>
              <span className="safe-review-callout-body">
                {t('safeClean.review.body', {
                  size: formatBytes(reportSummary.reviewSuggestedSizeBytes),
                  count: reportSummary.totalReviewSuggestedCount,
                })}
              </span>
            </div>
            <button
              type="button"
              className="btn-subtle-pill"
              onClick={onInspectReviewSuggested}
              data-testid="safe-review-callout-btn"
            >
              {t('safeClean.review.cta')}
            </button>
          </section>
        )}
      </div>
    </div>
  );
}
