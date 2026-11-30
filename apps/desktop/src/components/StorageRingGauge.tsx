import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import { CountUp } from './CountUp';
import { RECOMMENDATION_FILL } from '../lib/theme';
import type { CleanupRecommendation } from '../rpc/types';

interface StorageRingGaugeProps {
  recommendedBytes: number;
  reviewBytes: number;
  protectedBytes: number;
  highlightedTier: CleanupRecommendation | null;
}

export function StorageRingGauge({
  recommendedBytes,
  reviewBytes,
  protectedBytes,
  highlightedTier,
}: StorageRingGaugeProps) {
  const { t } = useI18n();
  const cleanableTotal = Math.max(0, recommendedBytes) + Math.max(0, reviewBytes);
  const grandTotal = cleanableTotal + Math.max(0, protectedBytes);

  const radius = 37;
  const circumference = 2 * Math.PI * radius;

  const segments: Array<{ tier: CleanupRecommendation; bytes: number; color: string }> = [
    { tier: 'recommended', bytes: Math.max(0, recommendedBytes), color: RECOMMENDATION_FILL.recommended },
    { tier: 'reviewSuggested', bytes: Math.max(0, reviewBytes), color: RECOMMENDATION_FILL.reviewSuggested },
    { tier: 'notRecommended', bytes: Math.max(0, protectedBytes), color: RECOMMENDATION_FILL.notRecommended },
  ];

  let offsetAccumulator = 0;

  return (
    <div
      style={{
        position: 'relative',
        width: 90,
        height: 90,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
      aria-label={t('ring.ariaLabel', { size: formatBytes(cleanableTotal) })}
    >
      <svg width="90" height="90" viewBox="0 0 90 90" style={{ transform: 'rotate(-90deg)' }}>
        <circle
          cx="45"
          cy="45"
          r={radius}
          fill="none"
          stroke="var(--surface-muted)"
          strokeWidth="8"
        />
        {grandTotal > 0 &&
          segments.map((seg) => {
            if (seg.bytes <= 0) return null;
            const fraction = seg.bytes / grandTotal;
            const dashLength = Math.max(3, fraction * circumference - 2);
            const dashOffset = -offsetAccumulator * circumference;
            offsetAccumulator += fraction;
            const dimmed = highlightedTier !== null && highlightedTier !== seg.tier;
            return (
              <circle
                key={seg.tier}
                cx="45"
                cy="45"
                r={radius}
                fill="none"
                stroke={seg.color}
                strokeWidth={highlightedTier === seg.tier ? 9.5 : 8}
                strokeLinecap="round"
                strokeDasharray={`${dashLength} ${circumference}`}
                strokeDashoffset={dashOffset}
                style={{
                  opacity: dimmed ? 0.28 : 1,
                  transition: 'opacity 160ms ease, stroke-width 160ms ease',
                }}
              />
            );
          })}
      </svg>

      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
          pointerEvents: 'none',
        }}
      >
        <CountUp
          value={cleanableTotal}
          className="mono-num"
          style={{ fontSize: 13.5, fontWeight: 700, lineHeight: 1.1 }}
        />
        <span style={{ fontSize: 10, color: 'var(--text-tertiary)', marginTop: 2 }}>{t('ring.cleanableShort')}</span>
      </div>
    </div>
  );
}
