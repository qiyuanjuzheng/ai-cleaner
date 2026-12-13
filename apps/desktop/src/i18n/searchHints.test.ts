import { describe, expect, it } from 'vitest';
import { en } from './messages/en';
import { ja } from './messages/ja';
import { zhCN } from './messages/zh-CN';
import { buildLocalizedSearchHints } from './searchHints';
import { createTranslator } from './translator';

describe('buildLocalizedSearchHints', () => {
  it('returns empty hints for zh-CN or blank queries', () => {
    const zh = createTranslator('zh-CN', zhCN, en);
    const enTr = createTranslator('en', en, en);
    expect(buildLocalizedSearchHints('cache', 'zh-CN', zh.t)).toEqual({});
    expect(buildLocalizedSearchHints('   ', 'en', enTr.t)).toEqual({});
    expect(buildLocalizedSearchHints(null, 'en', enTr.t)).toEqual({});
  });

  it('matches English rule copy and categories in en locale', () => {
    const enTr = createTranslator('en', en, en);
    const hints = buildLocalizedSearchHints('cache', 'en', enTr.t);
    expect(hints.matchingRuleIds?.length).toBeGreaterThan(0);
    expect(hints.matchingCategories).toContain('cache');
  });

  it('matches both Japanese and English rule terms in ja locale without duplicates', () => {
    const jaTr = createTranslator('ja', ja, en);
    const jaHints = buildLocalizedSearchHints('キャッシュ', 'ja', jaTr.t);
    expect(jaHints.matchingRuleIds?.length).toBeGreaterThan(0);
    expect(jaHints.matchingCategories).toContain('cache');
    expect(new Set(jaHints.matchingRuleIds).size).toBe(jaHints.matchingRuleIds?.length);

    const enFallbackHints = buildLocalizedSearchHints('transcripts', 'ja', jaTr.t);
    expect(enFallbackHints.matchingRuleIds?.length).toBeGreaterThan(0);
  });
});
