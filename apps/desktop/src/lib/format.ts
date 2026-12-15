import type {
  CleanupRecommendation,
  ItemAgeFilter,
  ItemSortOrder,
  PlatformKind,
  ResolvedLocale,
  ScanCategory,
  ScanStage,
} from '../rpc/types';

/**
 * Formats byte counts cleanly using decimal units (matching macOS Finder / ByteCountFormatter(.file)).
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1000 && unitIndex < units.length - 1) {
    value /= 1000;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${Math.round(value)} B`;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const formatted = Number(value.toFixed(decimals)).toString();
  return `${formatted} ${units[unitIndex]}`;
}

const dateTimeOptions: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
};
const dateTimeFormatters = new Map<ResolvedLocale, Intl.DateTimeFormat>();
let shortEnglishDateTimeFormatter: Intl.DateTimeFormat | undefined;
let shortJapaneseDateTimeFormatter: Intl.DateTimeFormat | undefined;

export function formatDateTime(
  iso: string | Date | null | undefined,
  locale: ResolvedLocale = 'zh-CN'
): string {
  if (!iso) return '—';
  const date = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(date.getTime())) return '—';
  let formatter = dateTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, dateTimeOptions);
    dateTimeFormatters.set(locale, formatter);
  }
  return formatter.format(date);
}

export function formatShortDateTime(
  iso: string | Date | null | undefined,
  locale: ResolvedLocale = 'zh-CN'
): string {
  if (!iso) return '—';
  const date = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(date.getTime())) return '—';
  if (locale === 'zh-CN') {
    return formatDateTime(date, 'zh-CN').slice(5, 16);
  }
  if (locale === 'ja') {
    shortJapaneseDateTimeFormatter ??= new Intl.DateTimeFormat('ja', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return shortJapaneseDateTimeFormatter.format(date);
  }
  shortEnglishDateTimeFormatter ??= new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return shortEnglishDateTimeFormatter.format(date);
}

export function formatTimeShort(
  iso: string | Date | null | undefined,
  locale: ResolvedLocale = 'zh-CN'
): string {
  if (!iso) return '';
  const date = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatShortMonthDay(date: Date, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(date);
  }
  if (locale === 'ja') {
    return new Intl.DateTimeFormat('ja', { month: 'numeric', day: 'numeric' }).format(date);
  }
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(date);
}

export function formatFullDate(date: Date, locale: ResolvedLocale = 'zh-CN'): string {
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(date);
}

export function abbreviatePath(rawPath: string, platform: PlatformKind): string {
  if (!rawPath) return '';
  if (platform === 'windows') {
    const cleaned = rawPath.replace(/^\\\\\?\\|^\/\/\?\//, '');
    const winMatch = cleaned.match(/^[A-Za-z]:([\\/])Users\1[^\\/]+([\\/].*)?$/i);
    if (winMatch) {
      return `~${winMatch[2] ?? ''}`;
    }
    return cleaned;
  }
  const posixMatch = rawPath.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (posixMatch) {
    return `~${posixMatch[1] ?? ''}`;
  }
  return rawPath;
}

export function fileManagerName(platform: PlatformKind, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    switch (platform) {
      case 'macos':
        return 'Finder';
      case 'windows':
        return 'File Explorer';
      case 'linux':
        return 'File Manager';
    }
  }
  if (locale === 'ja') {
    switch (platform) {
      case 'macos':
        return 'Finder';
      case 'windows':
        return 'エクスプローラー';
      case 'linux':
        return 'ファイルマネージャー';
    }
  }
  switch (platform) {
    case 'macos':
      return '访达';
    case 'windows':
      return '文件资源管理器';
    case 'linux':
      return '文件管理器';
  }
}

export function trashName(platform: PlatformKind, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    return platform === 'windows' ? 'Recycle Bin' : 'Trash';
  }
  if (locale === 'ja') {
    return 'ごみ箱';
  }
  return platform === 'macos' ? '废纸篓' : '回收站';
}

export function trashRestoreHint(platform: PlatformKind, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    if (platform === 'macos') {
      return 'To restore, open Trash and choose "Put Back".';
    }
    if (platform === 'windows') {
      return 'To restore, open the Recycle Bin and restore the file.';
    }
    return 'To restore, open your system Trash and restore the file.';
  }
  if (locale === 'ja') {
    if (platform === 'macos') {
      return '復元するには、ごみ箱を開いて「戻す」を選択してください。';
    }
    if (platform === 'windows') {
      return '復元するには、ごみ箱を開いてファイルを元に戻してください。';
    }
    return '復元するには、システムのごみ箱を開いてファイルを元に戻してください。';
  }
  if (platform === 'macos') {
    return '如需恢复，请在废纸篓中选择「放回原处」。';
  }
  return '如需恢复，可在系统回收站中还原对应文件。';
}

export function revealActionTitle(platform: PlatformKind, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    switch (platform) {
      case 'macos':
        return 'Reveal in Finder';
      case 'windows':
        return 'Show in File Explorer';
      case 'linux':
        return 'Show in File Manager';
    }
  }
  if (locale === 'ja') {
    switch (platform) {
      case 'macos':
        return 'Finder で表示';
      case 'windows':
        return 'エクスプローラーで表示';
      case 'linux':
        return 'ファイルマネージャーで表示';
    }
  }
  switch (platform) {
    case 'macos':
      return '在 Finder 中显示';
    case 'windows':
      return '在文件资源管理器中显示';
    case 'linux':
      return '在文件管理器中显示';
  }
}

export function diskLabel(platform: PlatformKind, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    if (platform === 'windows') return 'System Drive';
    if (platform === 'linux') return 'System Disk';
    return 'Startup Disk';
  }
  if (locale === 'ja') {
    if (platform === 'windows') return 'システムドライブ';
    if (platform === 'linux') return 'システムディスク';
    return '起動ディスク';
  }
  if (platform === 'windows') return '系统磁盘';
  if (platform === 'linux') return '系统磁盘';
  return '启动磁盘';
}

export function recommendationDisplayName(
  rec: CleanupRecommendation,
  locale: ResolvedLocale = 'zh-CN'
): string {
  if (locale === 'en') {
    switch (rec) {
      case 'recommended':
        return 'Recommended';
      case 'reviewSuggested':
        return 'Review Suggested';
      case 'notRecommended':
        return 'Not Recommended';
    }
  }
  if (locale === 'ja') {
    switch (rec) {
      case 'recommended':
        return '推奨';
      case 'reviewSuggested':
        return '要確認';
      case 'notRecommended':
        return '非推奨';
    }
  }
  switch (rec) {
    case 'recommended':
      return '建议清理';
    case 'reviewSuggested':
      return '按需清理';
    case 'notRecommended':
      return '不建议清理';
  }
}

export function categoryDisplayName(
  category: ScanCategory,
  locale: ResolvedLocale = 'zh-CN'
): string {
  if (locale === 'en') {
    switch (category) {
      case 'sessions':
        return 'Chat Sessions';
      case 'cache':
        return 'Cache';
      case 'temporary':
        return 'Temporary Files';
      case 'logs':
        return 'Logs';
      case 'custom':
        return 'Other';
      case 'protectedData':
        return 'Protected Data';
    }
  }
  if (locale === 'ja') {
    switch (category) {
      case 'sessions':
        return 'チャットセッション';
      case 'cache':
        return 'キャッシュ';
      case 'temporary':
        return '一時ファイル';
      case 'logs':
        return 'ログ';
      case 'custom':
        return 'カスタムディレクトリ';
      case 'protectedData':
        return '保護されたデータ';
    }
  }
  switch (category) {
    case 'sessions':
      return '会话记录';
    case 'cache':
      return '缓存';
    case 'temporary':
      return '临时文件';
    case 'logs':
      return '日志';
    case 'custom':
      return '其他';
    case 'protectedData':
      return '受保护数据';
  }
}

export function categoryShortTitle(
  category: ScanCategory,
  locale: ResolvedLocale = 'zh-CN'
): string {
  if (locale === 'en') {
    switch (category) {
      case 'sessions':
        return 'Sessions';
      case 'cache':
        return 'Cache';
      case 'temporary':
        return 'Temp';
      case 'logs':
        return 'Logs';
      case 'custom':
        return 'Other';
      case 'protectedData':
        return 'Protected';
    }
  }
  if (locale === 'ja') {
    switch (category) {
      case 'sessions':
        return 'セッション';
      case 'cache':
        return 'キャッシュ';
      case 'temporary':
        return '一時';
      case 'logs':
        return 'ログ';
      case 'custom':
        return 'カスタム';
      case 'protectedData':
        return '保護';
    }
  }
  switch (category) {
    case 'sessions':
      return '会话';
    case 'cache':
      return '缓存';
    case 'temporary':
      return '临时';
    case 'logs':
      return '日志';
    case 'custom':
      return '其他';
    case 'protectedData':
      return '受保护';
  }
}

export function stageDisplayName(stage: ScanStage, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    switch (stage) {
      case 'scanningClients':
        return 'Scanning clients';
      case 'analyzingCacheFiles':
        return 'Analyzing cache files';
      case 'tallyingCleanableSpace':
        return 'Tallying cleanable space';
    }
  }
  if (locale === 'ja') {
    switch (stage) {
      case 'scanningClients':
        return 'クライアントをスキャン中';
      case 'analyzingCacheFiles':
        return 'キャッシュファイルを解析中';
      case 'tallyingCleanableSpace':
        return '解放可能な容量を集計中';
    }
  }
  switch (stage) {
    case 'scanningClients':
      return '扫描客户端';
    case 'analyzingCacheFiles':
      return '分析缓存文件';
    case 'tallyingCleanableSpace':
      return '统计可释放空间';
  }
}

export function ageFilterDisplayName(age: ItemAgeFilter, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    switch (age) {
      case 'all':
        return 'Any time';
      case 'olderThan7Days':
        return 'Older than 7 days';
      case 'olderThan30Days':
        return 'Older than 30 days';
      case 'olderThan90Days':
        return 'Older than 90 days';
    }
  }
  if (locale === 'ja') {
    switch (age) {
      case 'all':
        return '全期間';
      case 'olderThan7Days':
        return '7 日前';
      case 'olderThan30Days':
        return '30 日前';
      case 'olderThan90Days':
        return '90 日前';
    }
  }
  switch (age) {
    case 'all':
      return '全部时间';
    case 'olderThan7Days':
      return '7 天前';
    case 'olderThan30Days':
      return '30 天前';
    case 'olderThan90Days':
      return '90 天前';
  }
}

export function sortOrderDisplayName(sort: ItemSortOrder, locale: ResolvedLocale = 'zh-CN'): string {
  if (locale === 'en') {
    switch (sort) {
      case 'sizeDesc':
        return 'Size: Largest First';
      case 'sizeAsc':
        return 'Size: Smallest First';
      case 'modifiedDesc':
        return 'Modified: Newest First';
      case 'modifiedAsc':
        return 'Modified: Oldest First';
      case 'nameAsc':
        return 'Name A–Z';
    }
  }
  if (locale === 'ja') {
    switch (sort) {
      case 'sizeDesc':
        return 'サイズ: 大きい順';
      case 'sizeAsc':
        return 'サイズ: 小さい順';
      case 'modifiedDesc':
        return '更新日: 新しい順';
      case 'modifiedAsc':
        return '更新日: 古い順';
      case 'nameAsc':
        return '名前 A–Z';
    }
  }
  switch (sort) {
    case 'sizeDesc':
      return '体积从大到小';
    case 'sizeAsc':
      return '体积从小到大';
    case 'modifiedDesc':
      return '修改时间从新到旧';
    case 'modifiedAsc':
      return '修改时间从旧到新';
    case 'nameAsc':
      return '名称 A–Z';
  }
}
