import { categoryDisplayName, recommendationDisplayName } from '../lib/format';
import {
  OTHER_AI_TEMP_CLIENT_ID,
  UNATTRIBUTED_TEMP_CLIENT_ID,
  type CleanupRecommendation,
  type FilterDTO,
  type ResolvedLocale,
  type ScanCategory,
} from '../rpc/types';
import type { MessageKey } from './messages/zh-CN';
import { EN_RULE_COPY } from './rules.en.generated';
import { JA_RULE_COPY } from './rules.ja.generated';
import type { Translator } from './translator';

const ALL_CATEGORIES: readonly ScanCategory[] = [
  'sessions',
  'cache',
  'temporary',
  'logs',
  'custom',
  'protectedData',
];

const ALL_RECOMMENDATIONS: readonly CleanupRecommendation[] = [
  'recommended',
  'reviewSuggested',
  'notRecommended',
];

/**
 * Computes optional localized match hints for `FilterDTO` so Sidecar's `ScanItemFilter`
 * matches localized rule names/explanations, pseudo-client labels, categories, recommendations,
 * and "Recently Modified" searches instantaneously without storing multi-language prose in Swift.
 */
export function buildLocalizedSearchHints(
  rawSearch: string | null | undefined,
  locale: ResolvedLocale,
  t: Translator<MessageKey>['t']
): Pick<
  FilterDTO,
  | 'matchingRuleIds'
  | 'matchingClientIds'
  | 'matchingCategories'
  | 'matchingRecommendations'
  | 'matchRecentlyModified'
> {
  const query = rawSearch?.trim().toLowerCase() ?? '';
  if (!query || locale === 'zh-CN') {
    return {};
  }

  const ruleTables = locale === 'ja' ? [JA_RULE_COPY, EN_RULE_COPY] : [EN_RULE_COPY];
  const matchingRuleIdSet = new Set<string>();
  for (const ruleTable of ruleTables) {
    for (const [ruleId, copy] of Object.entries(ruleTable)) {
      if (
        copy.displayName.toLowerCase().includes(query) ||
        copy.explanation.toLowerCase().includes(query)
      ) {
        matchingRuleIdSet.add(ruleId);
      }
    }
  }
  const matchingRuleIds = Array.from(matchingRuleIdSet);

  const matchingClientIds: string[] = [];
  if (t('client.otherAiTemp').toLowerCase().includes(query)) {
    matchingClientIds.push(OTHER_AI_TEMP_CLIENT_ID);
  }
  if (t('client.unattributedTemp').toLowerCase().includes(query)) {
    matchingClientIds.push(UNATTRIBUTED_TEMP_CLIENT_ID);
  }

  const matchingCategories = ALL_CATEGORIES.filter((category) =>
    categoryDisplayName(category, locale).toLowerCase().includes(query)
  );

  const matchingRecommendations = ALL_RECOMMENDATIONS.filter((rec) =>
    recommendationDisplayName(rec, locale).toLowerCase().includes(query)
  );

  const matchRecentlyModified = t('items.row.recentModified').toLowerCase().includes(query);

  return {
    ...(matchingRuleIds.length > 0 ? { matchingRuleIds } : {}),
    ...(matchingClientIds.length > 0 ? { matchingClientIds } : {}),
    ...(matchingCategories.length > 0 ? { matchingCategories } : {}),
    ...(matchingRecommendations.length > 0 ? { matchingRecommendations } : {}),
    ...(matchRecentlyModified ? { matchRecentlyModified: true } : {}),
  };
}
