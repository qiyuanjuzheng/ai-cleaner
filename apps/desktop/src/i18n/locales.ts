import type { LanguagePreference, ResolvedLocale } from '../rpc/types';

export interface LocaleMeta {
  readonly id: ResolvedLocale;
  readonly bcp47: string;
  /** Native autonym always displayed in the language switcher so users can always find their way back. */
  readonly nativeLabel: string;
  /** Compact toolbar trigger badge. */
  readonly shortLabel: string;
}

export const SUPPORTED_LOCALES: readonly LocaleMeta[] = [
  { id: 'zh-CN', bcp47: 'zh-CN', nativeLabel: '简体中文', shortLabel: '中文' },
  { id: 'en', bcp47: 'en', nativeLabel: 'English', shortLabel: 'EN' },
  { id: 'ja', bcp47: 'ja', nativeLabel: '日本語', shortLabel: 'JA' },
] as const;

export const DEFAULT_LANGUAGE_PREFERENCE: LanguagePreference = 'system';

const SUPPORTED_PREFERENCES = new Set<string>(['system', 'zh-CN', 'en', 'ja']);

export function normalizeLanguagePreference(raw: unknown): LanguagePreference {
  return typeof raw === 'string' && SUPPORTED_PREFERENCES.has(raw)
    ? (raw as LanguagePreference)
    : DEFAULT_LANGUAGE_PREFERENCE;
}

export function localeMetaFor(locale: ResolvedLocale): LocaleMeta {
  return SUPPORTED_LOCALES.find((item) => item.id === locale) ?? SUPPORTED_LOCALES[0];
}

export function readSystemLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return ['en'];
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages;
  }
  return navigator.language ? [navigator.language] : ['en'];
}

/**
 * Resolves a persisted `LanguagePreference` against the OS/browser preferred language list.
 * - Explicit `'zh-CN'`, `'en'`, or `'ja'` returns as-is.
 * - `'system'` scans `systemLanguages` in priority order: any `zh` / `zh-*` tag resolves to `'zh-CN'`,
 *   any `ja` / `ja-*` tag resolves to `'ja'`, any `en` / `en-*` tag resolves to `'en'`,
 *   and unrecognized or empty lists default to `'en'`.
 */
export function resolveLocale(
  preference: LanguagePreference,
  systemLanguages: readonly string[] = readSystemLanguages()
): ResolvedLocale {
  if (preference === 'zh-CN' || preference === 'en' || preference === 'ja') {
    return preference;
  }
  for (const raw of systemLanguages) {
    const tag = raw.trim().toLowerCase().replace(/_/g, '-');
    if (!tag) continue;
    if (tag === 'zh' || tag.startsWith('zh-')) {
      return 'zh-CN';
    }
    if (tag === 'ja' || tag.startsWith('ja-')) {
      return 'ja';
    }
    if (tag === 'en' || tag.startsWith('en-')) {
      return 'en';
    }
  }
  return 'en';
}
