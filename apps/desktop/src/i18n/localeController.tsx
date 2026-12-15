import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { CoreClient } from '../rpc/client';
import type {
  CleanableItemDTO,
  CleanupFailureDTO,
  LanguagePreference,
  PlatformKind,
  ResolvedLocale,
  UninstallBlockerDTO,
  UninstallEntryDTO,
  UninstallFailureDTO,
  UninstallPackageOutcomeDTO,
  UninstallPlanDTO,
  UninstallSkippedEntryDTO,
} from '../rpc/types';
import {
  localizeClientName,
  localizeError,
  localizeFailureReason,
  localizeItem,
  localizePackageOutcome,
  localizeSkippedReason,
  localizeUninstallBlocker,
  localizeUninstallEntryName,
  localizeUninstallWarnings,
  type LocalizedItemFields,
} from './dtoLocalizers';
import {
  DEFAULT_LANGUAGE_PREFERENCE,
  readSystemLanguages,
  resolveLocale,
} from './locales';
import { en } from './messages/en';
import { ja } from './messages/ja';
import { zhCN, type MessageKey } from './messages/zh-CN';
import { createTranslator, type Translator } from './translator';

export const MESSAGE_CATALOGS = {
  'zh-CN': zhCN,
  en,
  ja,
} as const;

export interface I18nContextValue {
  readonly preference: LanguagePreference;
  readonly locale: ResolvedLocale;
  readonly systemLocale: ResolvedLocale;
  readonly translator: Translator<MessageKey>;
  readonly t: Translator<MessageKey>['t'];
  setLanguage(next: LanguagePreference): void;
  localizeClientName(clientId: string, fallbackName: string): string;
  localizeItem(item: CleanableItemDTO): LocalizedItemFields;
  localizeUninstallEntryName(entry: Pick<UninstallEntryDTO, 'id' | 'displayName'>): string;
  localizeUninstallBlocker(blocker: UninstallBlockerDTO): string;
  localizeUninstallWarnings(
    plan: Pick<UninstallPlanDTO, 'warnings' | 'warningMessages'>,
    platform?: PlatformKind
  ): string[];
  localizeSkippedReason(entry: Pick<UninstallSkippedEntryDTO, 'reason' | 'reasonMessage'>): string;
  localizeFailureReason(
    failure: Pick<CleanupFailureDTO | UninstallFailureDTO, 'reason' | 'reasonMessage'>,
    platform?: PlatformKind
  ): string;
  localizePackageOutcome(outcome: Pick<UninstallPackageOutcomeDTO, 'message' | 'messageDetail'>): string;
  localizeError(error: unknown): string;
}

function createFallbackContext(locale: ResolvedLocale): I18nContextValue {
  const translator = createTranslator(locale, MESSAGE_CATALOGS[locale], en);
  return {
    preference: locale,
    locale,
    systemLocale: locale,
    translator,
    t: translator.t,
    setLanguage: () => {},
    localizeClientName: (id, fallback) => localizeClientName(id, fallback, translator.t, locale),
    localizeItem: (item) => localizeItem(item, translator),
    localizeUninstallEntryName: (entry) => localizeUninstallEntryName(entry, locale),
    localizeUninstallBlocker: (blocker) => localizeUninstallBlocker(blocker, translator.t),
    localizeUninstallWarnings: (plan, platform) => localizeUninstallWarnings(plan, translator, platform),
    localizeSkippedReason: (entry) => localizeSkippedReason(entry, translator),
    localizeFailureReason: (failure, platform) => localizeFailureReason(failure, translator, platform),
    localizePackageOutcome: (outcome) => localizePackageOutcome(outcome, translator),
    localizeError: (error) => localizeError(error, translator),
  };
}

const DEFAULT_CONTEXT_VALUE = createFallbackContext('zh-CN');

const I18nContext = createContext<I18nContextValue>(DEFAULT_CONTEXT_VALUE);

export interface LocaleProviderProps {
  core?: Pick<CoreClient, 'setSettings' | 'syncAppLocale'>;
  initialPreference?: LanguagePreference;
  lateLanguage?: Promise<LanguagePreference | null>;
  systemLanguages?: () => readonly string[];
  children: ReactNode;
}

export function LocaleProvider({
  core,
  initialPreference = DEFAULT_LANGUAGE_PREFERENCE,
  lateLanguage,
  systemLanguages = readSystemLanguages,
  children,
}: LocaleProviderProps) {
  const [preference, setPreference] = useState<LanguagePreference>(initialPreference);
  const [systemLangList, setSystemLangList] = useState<readonly string[]>(() => systemLanguages());
  const userChangedRef = useRef(false);

  const systemLocale = useMemo(
    () => resolveLocale('system', systemLangList),
    [systemLangList]
  );
  const locale = useMemo(
    () => resolveLocale(preference, systemLangList),
    [preference, systemLangList]
  );

  // Keep `<html lang>` and native Tauri application menu synchronized with active locale.
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
    void core?.syncAppLocale?.(locale);
  }, [core, locale]);

  // Subscribe to OS/browser language changes (only affects UI when preference === 'system').
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleLanguageChange = () => {
      setSystemLangList(systemLanguages());
    };
    window.addEventListener('languagechange', handleLanguageChange);
    return () => window.removeEventListener('languagechange', handleLanguageChange);
  }, [systemLanguages]);

  // Apply late-arriving saved language from boot race without writing back to Sidecar.
  useEffect(() => {
    if (!lateLanguage) return;
    let active = true;
    void lateLanguage.then((saved) => {
      if (!active || !saved || userChangedRef.current) return;
      setPreference(saved);
    });
    return () => {
      active = false;
    };
  }, [lateLanguage]);

  const setLanguage = useCallback(
    (next: LanguagePreference) => {
      userChangedRef.current = true;
      setPreference(next);
      if (core) {
        void core.setSettings({ language: next }).catch((err) => {
          console.warn('[i18n] Failed to persist language setting, keeping session choice', err);
        });
      }
    },
    [core]
  );

  const translator = useMemo(
    () => createTranslator(locale, MESSAGE_CATALOGS[locale], en),
    [locale]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      preference,
      locale,
      systemLocale,
      translator,
      t: translator.t,
      setLanguage,
      localizeClientName: (id, fallback) => localizeClientName(id, fallback, translator.t, locale),
      localizeItem: (item) => localizeItem(item, translator),
      localizeUninstallEntryName: (entry) => localizeUninstallEntryName(entry, locale),
      localizeUninstallBlocker: (blocker) => localizeUninstallBlocker(blocker, translator.t),
      localizeUninstallWarnings: (plan, platform) => localizeUninstallWarnings(plan, translator, platform),
      localizeSkippedReason: (entry) => localizeSkippedReason(entry, translator),
      localizeFailureReason: (failure, platform) => localizeFailureReason(failure, translator, platform),
      localizePackageOutcome: (outcome) => localizePackageOutcome(outcome, translator),
      localizeError: (error) => localizeError(error, translator),
    }),
    [preference, locale, systemLocale, translator, setLanguage]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
