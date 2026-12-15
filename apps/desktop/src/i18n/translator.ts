import type { LocalizedMessageDTO, LocalizedParamValue, ResolvedLocale } from '../rpc/types';

export type PluralMessage = Partial<Record<Intl.LDMLPluralRule, string>> & {
  readonly other: string;
};

export type MessageValue = string | PluralMessage;
export type MessageCatalog<K extends string = string> = Readonly<Record<K, MessageValue>>;
export type TranslationParams = Record<string, string | number | undefined>;

const pluralRulesCache = new Map<ResolvedLocale, Intl.PluralRules>();

function getPluralRules(locale: ResolvedLocale): Intl.PluralRules {
  let cached = pluralRulesCache.get(locale);
  if (!cached) {
    cached = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, cached);
  }
  return cached;
}

function selectTemplate(entry: MessageValue, locale: ResolvedLocale, params?: TranslationParams): string {
  if (typeof entry === 'string') return entry;
  const rawCount = params?.count;
  const count = typeof rawCount === 'number' ? rawCount : Number(rawCount);
  if (Number.isFinite(count)) {
    const rule = getPluralRules(locale).select(count);
    const chosen = entry[rule];
    if (typeof chosen === 'string') return chosen;
  }
  return entry.other;
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key];
    return value === undefined ? match : String(value);
  });
}

export interface Translator<K extends string = string> {
  readonly locale: ResolvedLocale;
  t(key: K, params?: TranslationParams): string;
  hasKey(key: string): key is K;
  resolveLocalizedMessage(message: LocalizedMessageDTO | null | undefined, fallback: string): string;
}

function isLocalizedMessage(value: LocalizedParamValue): value is LocalizedMessageDTO {
  return typeof value === 'object' && value !== null && typeof value.key === 'string';
}

export function createTranslator<K extends string>(
  locale: ResolvedLocale,
  catalog: MessageCatalog<K>,
  /**
   * Optional second-lookup catalog (conventionally the English catalog) tried when
   * `catalog` lacks a key, so third locales degrade to English instead of the raw
   * zh DTO text. zh-CN/en translators are unaffected: zh-CN.ts is the key authority
   * and en is compile-forced complete against it, so the layer never fires for them.
   */
  fallbackCatalog?: MessageCatalog<K>
): Translator<K> {
  const hasKey = (key: string): key is K =>
    Object.prototype.hasOwnProperty.call(catalog, key) ||
    (fallbackCatalog !== undefined && Object.prototype.hasOwnProperty.call(fallbackCatalog, key));

  const t = (key: K, params?: TranslationParams): string => {
    const entry = catalog[key] ?? fallbackCatalog?.[key];
    if (entry === undefined) return key;
    // Plural selection keeps the active locale: for a fallback-catalog entry the active
    // locale's rules pick a cardinality that is at least valid for the rendered string.
    return interpolate(selectTemplate(entry, locale, params), params);
  };

  const resolveLocalizedMessage = (
    message: LocalizedMessageDTO | null | undefined,
    fallback: string
  ): string => {
    if (!message || !hasKey(message.key)) {
      return fallback;
    }
    let resolvedParams: TranslationParams | undefined;
    if (message.params) {
      resolvedParams = {};
      for (const [paramKey, rawValue] of Object.entries(message.params)) {
        if (isLocalizedMessage(rawValue)) {
          resolvedParams[paramKey] = resolveLocalizedMessage(rawValue, rawValue.key);
        } else {
          resolvedParams[paramKey] = rawValue;
        }
      }
    }
    return t(message.key, resolvedParams);
  };

  return { locale, t, hasKey, resolveLocalizedMessage };
}
