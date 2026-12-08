import type { MessageKey } from '../i18n/messages/zh-CN';
import type {
  CleanableItemDTO,
  SafeBucketSummaryDTO,
  ScanCategory,
  TrashPreviewResponse,
} from '../rpc/types';

export const SAFE_BUCKET_ORDER: readonly ScanCategory[] = [
  'cache',
  'logs',
  'temporary',
  'custom',
  'sessions',
  'protectedData',
];

const SAFE_BUCKET_TITLE_KEYS: Record<ScanCategory, MessageKey> = {
  cache: 'safeClean.bucket.cache.title',
  logs: 'safeClean.bucket.logs.title',
  temporary: 'safeClean.bucket.temporary.title',
  custom: 'safeClean.bucket.custom.title',
  sessions: 'safeClean.bucket.sessions.title',
  protectedData: 'safeClean.bucket.protectedData.title',
};

const SAFE_BUCKET_DESCRIPTION_KEYS: Record<ScanCategory, MessageKey> = {
  cache: 'safeClean.bucket.cache.desc',
  logs: 'safeClean.bucket.logs.desc',
  temporary: 'safeClean.bucket.temporary.desc',
  custom: 'safeClean.bucket.custom.desc',
  sessions: 'safeClean.bucket.sessions.desc',
  protectedData: 'safeClean.bucket.protectedData.desc',
};

export function safeBucketTitleKey(category: ScanCategory): MessageKey {
  return SAFE_BUCKET_TITLE_KEYS[category];
}

export function safeBucketDescriptionKey(category: ScanCategory): MessageKey {
  return SAFE_BUCKET_DESCRIPTION_KEYS[category];
}

export function sumSafeBuckets(
  buckets: readonly SafeBucketSummaryDTO[],
  enabledCategories?: ReadonlySet<ScanCategory>
): { totalBytes: number; itemCount: number; clientIds: string[] } {
  const included: SafeBucketSummaryDTO[] = [];
  let totalBytes = 0;
  let itemCount = 0;

  for (const bucket of buckets) {
    if (enabledCategories && !enabledCategories.has(bucket.category)) {
      continue;
    }
    included.push(bucket);
    totalBytes += bucket.totalBytes;
    itemCount += bucket.itemCount;
  }

  included.sort((a, b) => b.totalBytes - a.totalBytes);
  const seen = new Set<string>();
  const clientIds: string[] = [];
  for (const bucket of included) {
    for (const clientId of bucket.clientIds) {
      if (!seen.has(clientId)) {
        seen.add(clientId);
        clientIds.push(clientId);
      }
    }
  }

  return { totalBytes, itemCount, clientIds };
}

export function isPureSafePreview(preview: TrashPreviewResponse): boolean {
  return (
    !preview.hasNotRecommended &&
    preview.items.length > 0 &&
    preview.items.every((item) => item.recommendation === 'recommended')
  );
}

export function summarizePreviewByCategory(items: readonly CleanableItemDTO[]): SafeBucketSummaryDTO[] {
  const grouped = new Map<
    ScanCategory,
    { itemCount: number; totalBytes: number; clientBytes: Map<string, number> }
  >();

  for (const item of items) {
    let entry = grouped.get(item.category);
    if (!entry) {
      entry = { itemCount: 0, totalBytes: 0, clientBytes: new Map() };
      grouped.set(item.category, entry);
    }
    entry.itemCount += 1;
    entry.totalBytes += item.sizeBytes;
    entry.clientBytes.set(item.clientId, (entry.clientBytes.get(item.clientId) ?? 0) + item.sizeBytes);
  }

  const result: SafeBucketSummaryDTO[] = [];
  for (const category of SAFE_BUCKET_ORDER) {
    const entry = grouped.get(category);
    if (!entry || entry.itemCount === 0) {
      continue;
    }
    const clientIds = [...entry.clientBytes.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([clientId]) => clientId);
    result.push({
      category,
      itemCount: entry.itemCount,
      totalBytes: entry.totalBytes,
      clientIds,
    });
  }

  return result;
}
