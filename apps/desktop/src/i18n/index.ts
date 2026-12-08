export {
  DEFAULT_LANGUAGE_PREFERENCE,
  SUPPORTED_LOCALES,
  localeMetaFor,
  normalizeLanguagePreference,
  readSystemLanguages,
  resolveLocale,
  type LocaleMeta,
} from './locales';
export {
  LocaleProvider,
  MESSAGE_CATALOGS,
  useI18n,
  type I18nContextValue,
  type LocaleProviderProps,
} from './localeController';
export {
  localizeBuiltinRuleName,
  localizeClientName,
  localizeDevCacheStatusReason,
  localizeDevCacheSubLabel,
  localizeError,
  localizeFailureReason,
  localizeItem,
  localizePackageOutcome,
  localizeProfileDescription,
  localizeProfileProtectedSummary,
  localizeSkippedReason,
  localizeUninstallBlocker,
  localizeUninstallEntryName,
  localizeUninstallWarnings,
  setPluginLocaleCatalog,
  type LocalizedItemFields,
} from './dtoLocalizers';
export { buildLocalizedSearchHints } from './searchHints';
export { createTranslator, type MessageCatalog, type MessageValue, type Translator } from './translator';
export type { MessageKey } from './messages/zh-CN';
