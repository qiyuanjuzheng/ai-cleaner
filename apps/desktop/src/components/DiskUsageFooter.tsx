import { diskLabel, formatBytes } from '../lib/format';
import type { DiskCapacityDTO, PlatformKind } from '../rpc/types';

interface DiskUsageFooterProps {
  capacity: DiskCapacityDTO | null;
  unavailable: boolean;
  lastScanTime: string;
  platform: PlatformKind;
}

export function DiskUsageFooter({ capacity, unavailable, lastScanTime, platform }: DiskUsageFooterProps) {
  const total = capacity?.total ?? null;
  const available = capacity?.available ?? null;
  const used = total !== null && available !== null ? Math.max(0, total - available) : null;
  const usedFraction = total && total > 0 && used !== null ? Math.min(1, Math.max(0, used / total)) : 0;

  return (
    <footer className="disk-footer mono-num" data-testid="disk-usage-footer">
      <div className="disk-footer-row">
        <span style={{ fontWeight: 600 }}>{diskLabel(platform)}</span>
        <span style={{ color: 'var(--text-secondary)' }}>
          {total !== null && available !== null
            ? `可用 ${formatBytes(available)} / ${formatBytes(total)}`
            : unavailable
              ? '暂无法读取'
              : '—'}
        </span>
      </div>

      <div className="disk-bar-track" aria-hidden="true">
        <div className="disk-bar-fill" style={{ transform: `scaleX(${usedFraction.toFixed(3)})` }} />
      </div>

      {lastScanTime && (
        <div className="disk-footer-row" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
          <span>上次扫描 {lastScanTime}</span>
        </div>
      )}
    </footer>
  );
}
