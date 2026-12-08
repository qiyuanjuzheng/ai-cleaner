import { describe, expect, it } from 'vitest';
import {
  isPureSafePreview,
  safeBucketDescriptionKey,
  safeBucketTitleKey,
  summarizePreviewByCategory,
  sumSafeBuckets,
} from './safeBuckets';
import type { CleanableItemDTO, SafeBucketSummaryDTO, ScanCategory, TrashPreviewResponse } from '../rpc/types';

describe('safeBuckets helpers', () => {
  it('sums only enabled categories and deduplicates clientIds by bytes', () => {
    const buckets: SafeBucketSummaryDTO[] = [
      { category: 'cache', itemCount: 10, totalBytes: 2000, clientIds: ['cursor', 'codex'] },
      { category: 'logs', itemCount: 5, totalBytes: 500, clientIds: ['codex', 'claude-code'] },
    ];
    const all = sumSafeBuckets(buckets);
    expect(all).toEqual({ totalBytes: 2500, itemCount: 15, clientIds: ['cursor', 'codex', 'claude-code'] });

    const onlyCache = sumSafeBuckets(buckets, new Set(['cache']));
    expect(onlyCache).toEqual({ totalBytes: 2000, itemCount: 10, clientIds: ['cursor', 'codex'] });

    const none = sumSafeBuckets(buckets, new Set());
    expect(none).toEqual({ totalBytes: 0, itemCount: 0, clientIds: [] });
  });

  it('detects pure safe preview only when all items are recommended', () => {
    const makeItem = (rec: CleanableItemDTO['recommendation']): CleanableItemDTO => ({
      id: `item-${rec}`,
      clientId: 'cursor',
      clientName: 'Cursor',
      ruleId: 'r1',
      displayName: 'Cache',
      preferredTitle: 'Cache',
      fileName: 'Cache',
      path: '/tmp/a',
      category: 'cache',
      recommendation: rec,
      safetyNote: '',
      requiresIndividualSelection: rec !== 'recommended',
      bulkSelectable: rec === 'recommended',
      selected: true,
      isRecentlyModified: false,
      isSessionArtifact: false,
      isDirectory: true,
      isCustom: false,
      sizeBytes: 100,
      fileCount: 1,
      modifiedAt: '2026-12-08T00:00:00Z',
    });
    const pureSafe: TrashPreviewResponse = {
      confirmationToken: 't1',
      totalBytes: 100,
      hasNotRecommended: false,
      items: [makeItem('recommended')],
    };
    const withReview: TrashPreviewResponse = {
      confirmationToken: 't2',
      totalBytes: 200,
      hasNotRecommended: false,
      items: [makeItem('recommended'), makeItem('reviewSuggested')],
    };
    const withRiskFlag: TrashPreviewResponse = {
      confirmationToken: 't3',
      totalBytes: 100,
      hasNotRecommended: true,
      items: [makeItem('recommended')],
    };
    const emptyPreview: TrashPreviewResponse = {
      confirmationToken: 't4',
      totalBytes: 0,
      hasNotRecommended: false,
      items: [],
    };
    expect(isPureSafePreview(pureSafe)).toBe(true);
    expect(isPureSafePreview(withReview)).toBe(false);
    expect(isPureSafePreview(withRiskFlag)).toBe(false);
    expect(isPureSafePreview(emptyPreview)).toBe(false);
  });

  it('summarizes preview items by category in canonical order', () => {
    const items = [
      { id: '1', clientId: 'codex', category: 'logs', sizeBytes: 300 },
      { id: '2', clientId: 'cursor', category: 'cache', sizeBytes: 1000 },
      { id: '3', clientId: 'codex', category: 'cache', sizeBytes: 500 },
      { id: '4', clientId: 'cursor', category: 'cache', sizeBytes: 200 },
      { id: '5', clientId: 'claude-code', category: 'temporary', sizeBytes: 400 },
    ] as CleanableItemDTO[];
    expect(summarizePreviewByCategory(items)).toEqual([
      { category: 'cache', itemCount: 3, totalBytes: 1700, clientIds: ['cursor', 'codex'] },
      { category: 'logs', itemCount: 1, totalBytes: 300, clientIds: ['codex'] },
      { category: 'temporary', itemCount: 1, totalBytes: 400, clientIds: ['claude-code'] },
    ]);
  });

  it('maps every ScanCategory to valid i18n keys', () => {
    const categories: ScanCategory[] = ['cache', 'logs', 'temporary', 'custom', 'sessions', 'protectedData'];
    for (const category of categories) {
      expect(safeBucketTitleKey(category)).toBe(`safeClean.bucket.${category}.title`);
      expect(safeBucketDescriptionKey(category)).toBe(`safeClean.bucket.${category}.desc`);
    }
  });
});
