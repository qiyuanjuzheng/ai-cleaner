import { describe, expect, it } from 'vitest';
import { normalizeLanguagePreference, resolveLocale } from './locales';

describe('locales', () => {
  it('normalizes valid preferences and falls back to system for unknown values', () => {
    expect(normalizeLanguagePreference('system')).toBe('system');
    expect(normalizeLanguagePreference('zh-CN')).toBe('zh-CN');
    expect(normalizeLanguagePreference('en')).toBe('en');
    expect(normalizeLanguagePreference(undefined)).toBe('system');
    expect(normalizeLanguagePreference(null)).toBe('system');
    expect(normalizeLanguagePreference('ja-JP')).toBe('system');
    expect(normalizeLanguagePreference(123)).toBe('system');
  });

  it('resolves explicit language preferences regardless of system languages', () => {
    expect(resolveLocale('zh-CN', ['en-US'])).toBe('zh-CN');
    expect(resolveLocale('en', ['zh-CN'])).toBe('en');
  });

  it('resolves system preference by scanning OS language priority order', () => {
    expect(resolveLocale('system', ['zh-Hans-CN', 'en-US'])).toBe('zh-CN');
    expect(resolveLocale('system', ['zh-TW'])).toBe('zh-CN');
    expect(resolveLocale('system', ['zh_CN'])).toBe('zh-CN');
    expect(resolveLocale('system', ['en-US', 'zh-CN'])).toBe('en');
    expect(resolveLocale('system', ['ja-JP', 'zh-CN'])).toBe('zh-CN');
    expect(resolveLocale('system', ['ja-JP', 'fr-FR'])).toBe('en');
    expect(resolveLocale('system', [])).toBe('en');
  });
});
