import { useI18n } from '../i18n';
import { diskLabel, formatBytes } from '../lib/format';
import type { DiskCapacityDTO, PlatformKind } from '../rpc/types';

interface DiskUsageFooterProps {
  capacity: DiskCapacityDTO | null;
  unavailable: boolean;
  lastScanTime: string;
  platform: PlatformKind;
}

export function DiskUsageFooter({ capacity, unavailable, lastScanTime, platform }: DiskUsageFooterProps) {
  const { locale, t } = useI18n();
  const total = capacity?.total ?? null;
  const available = capacity?.available ?? null;
  const used = total !== null && available !== null ? Math.max(0, total - available) : null;
  const usedFraction = total && total > 0 && used !== null ? Math.min(1, Math.max(0, used / total)) : 0;

  return (
    <footer className="disk-footer mono-num" data-testid="disk-usage-footer">
      <div className="disk-footer-row">
        <span style={{ fontWeight: 600 }}>{diskLabel(platform, locale)}</span>
        <span style={{ color: 'var(--text-secondary)' }}>
          {total !== null && available !== null
            ? t('disk.usage', { available: formatBytes(available), total: formatBytes(total) })
            : unavailable
              ? t('disk.unavailableShort')
              : '—'}
        </span>
      </div>

      <div className="disk-bar-track" aria-hidden="true">
        <div className="disk-bar-fill" style={{ transform: `scaleX(${usedFraction.toFixed(3)})` }} />
      </div>

      {lastScanTime && (
        <div className="disk-footer-row" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
          <span>{t('disk.lastScan', { time: lastScanTime })}</span>
        </div>
      )}
    </footer>
  );
}
