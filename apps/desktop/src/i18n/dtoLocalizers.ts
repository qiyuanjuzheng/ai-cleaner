import { fileManagerName, trashName } from '../lib/format';
import { CoreRpcError } from '../rpc/client';
import {
  OTHER_AI_TEMP_CLIENT_ID,
  GENERIC_WORKTREES_CLIENT_ID,
  INVENTORY_CLIENT_ID,
  SHARED_SKILLS_LIBRARY_CLIENT_ID,
  UNATTRIBUTED_TEMP_CLIENT_ID,
  type CleanableItemDTO,
  type CleanupFailureDTO,
  type InstalledPluginDTO,
  type LocalizedMessageDTO,
  type MCPServerDTO,
  type PlatformKind,
  type PluginLocaleRuleCopyDTO,
  type RejectedInventorySourceDTO,
  type ResolvedLocale,
  type UninstallBlockerDTO,
  type UninstallEntryDTO,
  type UninstallFailureDTO,
  type UninstallPackageOutcomeDTO,
  type UninstallPlanDTO,
  type UninstallSkippedEntryDTO,
} from '../rpc/types';
import type { MessageKey } from './messages/zh-CN';
import {
  EN_INSTALL_ENTRY_NAMES,
  EN_PROFILE_COPY,
  EN_RULE_COPY,
  type LocalizedProfileCopy,
  type LocalizedRuleCopy,
} from './rules.en.generated';
import {
  JA_INSTALL_ENTRY_NAMES,
  JA_PROFILE_COPY,
  JA_RULE_COPY,
} from './rules.ja.generated';
import type { Translator } from './translator';

interface PluginLocaleOverlay {
  readonly clientNames: Map<string, string>;
  readonly profileDescriptions: Map<string, string>;
  readonly profileProtectedSummaries: Map<string, string>;
  readonly rules: Map<string, PluginLocaleRuleCopyDTO>;
  readonly installEntries: Map<string, string>;
}

/**
 * Per-locale built-in copy tables generated from `clients/<id>/i18n/<locale>.json`
 * (see scripts/generate-built-in-rules.py). A new locale registers its generated
 * table here without touching the resolution logic below.
 */
interface BuiltinLocaleCopy {
  readonly rules: Readonly<Record<string, LocalizedRuleCopy>>;
  readonly profiles: Readonly<Record<string, LocalizedProfileCopy>>;
  readonly installEntryNames: Readonly<Record<string, string>>;
}

const BUILTIN_COPY_BY_LOCALE: Partial<Record<ResolvedLocale, BuiltinLocaleCopy>> = {
  en: {
    rules: EN_RULE_COPY,
    profiles: EN_PROFILE_COPY,
    installEntryNames: EN_INSTALL_ENTRY_NAMES,
  },
  ja: {
    rules: JA_RULE_COPY,
    profiles: JA_PROFILE_COPY,
    installEntryNames: JA_INSTALL_ENTRY_NAMES,
  },
};

/** Second copy source for locales without their own table entry. */
const EN_FALLBACK_LOCALE: ResolvedLocale = 'en';
/**
 * DTO-embedded copy is authored in Chinese: for zh-CN the raw DTO text already is the
 * zh copy, so resolution stops at the baseline instead of falling through to English.
 */
const DTO_BASELINE_LOCALE: ResolvedLocale = 'zh-CN';

function isDtoBaselineLocale(locale: ResolvedLocale): boolean {
  return locale === DTO_BASELINE_LOCALE;
}

/**
 * Copy sources (built-in tables and runtime plugin overlays) tried in order for
 * `locale`: zh-CN stops at the baseline (raw DTO text is its copy), any other
 * non-English locale falls back to the English source before the DTO baseline.
 */
function copySourceLocales(locale: ResolvedLocale): readonly ResolvedLocale[] {
  if (isDtoBaselineLocale(locale)) return [locale];
  return locale === EN_FALLBACK_LOCALE ? [locale] : [locale, EN_FALLBACK_LOCALE];
}

/** Rule IDs covered by any generated built-in table; their copy never comes from overlays. */
const BUILTIN_RULE_IDS: ReadonlySet<string> = new Set(
  Object.values(BUILTIN_COPY_BY_LOCALE).flatMap((tables) => Object.keys(tables.rules))
);

function builtinRuleCopy(ruleId: string, locale: ResolvedLocale): LocalizedRuleCopy | undefined {
  for (const sourceLocale of copySourceLocales(locale)) {
    const copy = BUILTIN_COPY_BY_LOCALE[sourceLocale]?.rules[ruleId];
    if (copy) return copy;
  }
  return undefined;
}

function builtinProfileCopy(
  profileId: string,
  locale: ResolvedLocale
): LocalizedProfileCopy | undefined {
  for (const sourceLocale of copySourceLocales(locale)) {
    const copy = BUILTIN_COPY_BY_LOCALE[sourceLocale]?.profiles[profileId];
    if (copy) return copy;
  }
  return undefined;
}

function builtinInstallEntryName(entryId: string, locale: ResolvedLocale): string | undefined {
  for (const sourceLocale of copySourceLocales(locale)) {
    const name = BUILTIN_COPY_BY_LOCALE[sourceLocale]?.installEntryNames[entryId];
    if (name !== undefined) return name;
  }
  return undefined;
}

/** Built-in rule display name for `locale` (per-locale table → en → caller fallback). */
export function localizeBuiltinRuleName(
  ruleId: string,
  fallback: string,
  locale: ResolvedLocale
): string {
  return builtinRuleCopy(ruleId, locale)?.displayName ?? fallback;
}

/** Runtime plugin overlay copy for `locale`, falling back to the English overlay. */
function overlayRuleCopy(
  ruleId: string,
  locale: ResolvedLocale
): PluginLocaleRuleCopyDTO | undefined {
  for (const sourceLocale of copySourceLocales(locale)) {
    const copy = pluginLocaleCatalog.get(sourceLocale)?.rules.get(ruleId);
    if (copy) return copy;
  }
  return undefined;
}

let pluginLocaleCatalog = new Map<string, PluginLocaleOverlay>();

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getOrCreateOverlay(
  catalog: Map<string, PluginLocaleOverlay>,
  locale: string
): PluginLocaleOverlay {
  let overlay = catalog.get(locale);
  if (!overlay) {
    overlay = {
      clientNames: new Map(),
      profileDescriptions: new Map(),
      profileProtectedSummaries: new Map(),
      rules: new Map(),
      installEntries: new Map(),
    };
    catalog.set(locale, overlay);
  }
  return overlay;
}

export function setPluginLocaleCatalog(plugins: readonly InstalledPluginDTO[]): void {
  const next = new Map<string, PluginLocaleOverlay>();
  // Apply non-active plugins first so active plugins always take precedence on any rule ID overlap.
  const ordered = [
    ...plugins.filter((plugin) => plugin.status !== 'active'),
    ...plugins.filter((plugin) => plugin.status === 'active'),
  ];
  for (const plugin of ordered) {
    if (!plugin.locales) continue;
    for (const [locale, bundle] of Object.entries(plugin.locales)) {
      if (!bundle) continue;
      const overlay = getOrCreateOverlay(next, locale);
      if (bundle.name) {
        overlay.clientNames.set(plugin.id, bundle.name);
      }
      if (bundle.description) {
        overlay.profileDescriptions.set(plugin.id, bundle.description);
      }
      if (bundle.protectedSummary) {
        overlay.profileProtectedSummaries.set(plugin.id, bundle.protectedSummary);
      }
      if (bundle.rules) {
        for (const [ruleId, ruleCopy] of Object.entries(bundle.rules)) {
          if (ruleCopy && (ruleCopy.displayName || ruleCopy.explanation)) {
            overlay.rules.set(ruleId, ruleCopy);
          }
        }
      }
      if (bundle.installEntries) {
        for (const [entryId, entryName] of Object.entries(bundle.installEntries)) {
          if (entryName) {
            overlay.installEntries.set(entryId, entryName);
          }
        }
      }
    }
  }
  pluginLocaleCatalog = next;
}

export function localizeClientName(
  clientId: string,
  fallbackName: string,
  t: Translator<MessageKey>['t'],
  locale: ResolvedLocale
): string {
  if (clientId === GENERIC_WORKTREES_CLIENT_ID) return t('worktrees.generic');
  if (clientId === SHARED_SKILLS_LIBRARY_CLIENT_ID) {
    return t('inventory.sharedLibrary');
  }
  if (clientId === INVENTORY_CLIENT_ID) {
    return t('inventory.title');
  }
  if (clientId === OTHER_AI_TEMP_CLIENT_ID) {
    return t('client.otherAiTemp');
  }
  if (clientId === UNATTRIBUTED_TEMP_CLIENT_ID) {
    return t('client.unattributedTemp');
  }
  // Built-in client names ship inside the DTO (zh baseline); overlays only cover plugins.
  if (hasOwn(EN_PROFILE_COPY, clientId)) {
    return fallbackName;
  }
  for (const sourceLocale of copySourceLocales(locale)) {
    const name = pluginLocaleCatalog.get(sourceLocale)?.clientNames.get(clientId);
    if (name) return name;
  }
  return fallbackName;
}

export function localizeProfileDescription(
  profileId: string,
  fallback: string,
  locale: ResolvedLocale
): string {
  if (hasOwn(EN_PROFILE_COPY, profileId)) {
    return builtinProfileCopy(profileId, locale)?.description ?? fallback;
  }
  for (const sourceLocale of copySourceLocales(locale)) {
    const description = pluginLocaleCatalog.get(sourceLocale)?.profileDescriptions.get(profileId);
    if (description) return description;
  }
  return fallback;
}

export function localizeProfileProtectedSummary(
  profileId: string,
  fallback: string,
  locale: ResolvedLocale
): string {
  if (hasOwn(EN_PROFILE_COPY, profileId)) {
    return builtinProfileCopy(profileId, locale)?.protectedSummary ?? fallback;
  }
  for (const sourceLocale of copySourceLocales(locale)) {
    const summary = pluginLocaleCatalog.get(sourceLocale)?.profileProtectedSummaries.get(profileId);
    if (summary) return summary;
  }
  return fallback;
}

export interface LocalizedItemFields {
  readonly displayName: string;
  readonly preferredTitle: string;
  readonly safetyNote: string;
  readonly hardProtectionReason?: string;
  readonly sourceBadge?: string;
  readonly clientName: string;
}

export function localizeItem(
  item: CleanableItemDTO,
  translator: Translator<MessageKey>
): LocalizedItemFields {
  const { locale, t, resolveLocalizedMessage } = translator;
  const clientName = localizeClientName(item.clientId, item.clientName, t, locale);
  const isRepoWorktree = item.sourceBadgeKey === 'repoWorktree' || item.sourceBadge === '仓库内 Worktree';
  // The baseline locale keeps the raw DTO text verbatim: structured messages resolve to
  // catalog wording that may differ from the shipped zh copy, and the custom-category
  // default only exists for locales that actually resolve copy.
  const resolveStructured = !isDtoBaselineLocale(locale);

  // Built-in static catalogs always take priority over runtime plugin overlays;
  // for the baseline locale built-in copy IS the raw DTO text (no table entry).
  const ruleCopy: PluginLocaleRuleCopyDTO | undefined = BUILTIN_RULE_IDS.has(item.ruleId)
    ? builtinRuleCopy(item.ruleId, locale)
    : overlayRuleCopy(item.ruleId, locale);

  // Display name: structured message > built-in/plugin rule match (when item name equals rule name / directory mode) > raw
  let displayName = item.displayName;
  if (item.displayNameMessage) {
    if (resolveStructured) {
      displayName = resolveLocalizedMessage(item.displayNameMessage, item.displayName);
    }
  } else if (
    ruleCopy?.displayName &&
    item.category !== 'sessions' &&
    item.displayName !== item.fileName
  ) {
    displayName = ruleCopy.displayName;
  }

  // Preferred title: structured message > sessionTitle > localized displayName > raw
  let preferredTitle = item.preferredTitle;
  if (item.preferredTitleMessage) {
    if (resolveStructured) {
      preferredTitle = resolveLocalizedMessage(item.preferredTitleMessage, item.preferredTitle);
    }
  } else if (!item.sessionTitle && item.preferredTitle === item.displayName) {
    preferredTitle = displayName;
  }

  // Hard protection reason
  const hardProtectionReason = item.hardProtectionReason
    ? resolveStructured
      ? resolveLocalizedMessage(item.hardProtectionMessage, item.hardProtectionReason)
      : item.hardProtectionReason
    : undefined;

  // Safety note: hardProtection (resolved) > structured safetyNoteMessage > built-in/plugin rule explanation > raw.
  // The baseline locale never substitutes copy for hard protection: it keeps the raw DTO note.
  let safetyNote: string;
  if (hardProtectionReason && resolveStructured) {
    safetyNote = hardProtectionReason;
  } else if (hardProtectionReason) {
    safetyNote = item.safetyNote;
  } else if (item.safetyNoteMessage) {
    safetyNote = resolveStructured
      ? resolveLocalizedMessage(item.safetyNoteMessage, item.safetyNote)
      : item.safetyNote;
  } else if (ruleCopy?.explanation) {
    safetyNote = ruleCopy.explanation;
  } else {
    safetyNote = item.safetyNote;
  }

  // Source badge: structured keys first, then legacy hosts that shipped the raw zh string
  let sourceBadge = item.sourceBadge;
  if (item.sourceBadgeKey === 'tmpSystem') {
    sourceBadge = t('items.badge.tmpSystem');
  } else if (item.sourceBadgeKey === 'tmpUser') {
    sourceBadge = t('items.badge.tmpUser');
  } else if (item.sourceBadgeKey === 'externalWorktree') {
    sourceBadge = t('worktrees.origin.external');
  } else if (isRepoWorktree) {
    sourceBadge = t('items.badge.repoWorktree');
  } else if (item.sourceBadge === '临时文件（/tmp）') {
    sourceBadge = t('items.badge.tmpSystem');
  } else if (item.sourceBadge === '临时文件（系统临时目录）') {
    sourceBadge = t('items.badge.tmpUser');
  }

  return {
    displayName,
    preferredTitle,
    safetyNote,
    hardProtectionReason,
    sourceBadge,
    clientName,
  };
}

export function localizeUninstallEntryName(
  entry: Pick<UninstallEntryDTO, 'id' | 'displayName'>,
  locale: ResolvedLocale
): string {
  const residueRuleId = entry.id.startsWith('residue-')
    ? entry.id.slice('residue-'.length)
    : undefined;

  // Built-in static catalogs always take priority over runtime plugin overlays; for the
  // baseline locale a built-in id has no table entry, so the raw DTO name ships as-is.
  if (
    hasOwn(EN_INSTALL_ENTRY_NAMES, entry.id) ||
    hasOwn(EN_RULE_COPY, entry.id) ||
    (residueRuleId !== undefined && hasOwn(EN_RULE_COPY, residueRuleId))
  ) {
    return (
      builtinInstallEntryName(entry.id, locale) ??
      builtinRuleCopy(entry.id, locale)?.displayName ??
      (residueRuleId !== undefined
        ? builtinRuleCopy(residueRuleId, locale)?.displayName
        : undefined) ??
      entry.displayName
    );
  }

  for (const sourceLocale of copySourceLocales(locale)) {
    const overlay = pluginLocaleCatalog.get(sourceLocale);
    if (!overlay) continue;
    const installName = overlay.installEntries.get(entry.id);
    if (installName) return installName;
    const ruleName = overlay.rules.get(entry.id)?.displayName;
    if (ruleName) return ruleName;
    if (residueRuleId) {
      const residueName = overlay.rules.get(residueRuleId)?.displayName;
      if (residueName) return residueName;
    }
  }

  return entry.displayName;
}

export function localizeUninstallBlocker(
  blocker: UninstallBlockerDTO,
  t: Translator<MessageKey>['t']
): string {
  switch (blocker.kind) {
    case 'running':
      return t('core.uninstall.blocker.running', { process: blocker.process ?? '' });
    case 'nothingToUninstall':
      return t('core.uninstall.blocker.nothingToUninstall');
    case 'protectionUnreadable':
      return t('core.uninstall.blocker.protectionUnreadable');
  }
}

function withPlatformParams(
  msg: LocalizedMessageDTO | undefined,
  locale: ResolvedLocale,
  platform: PlatformKind
): LocalizedMessageDTO | undefined {
  if (!msg) return undefined;
  return {
    ...msg,
    params: {
      trash: trashName(platform, locale),
      fileManager: fileManagerName(platform, locale),
      ...(msg.params ?? {}),
    },
  };
}

export function localizeUninstallWarnings(
  plan: Pick<UninstallPlanDTO, 'warnings' | 'warningMessages'>,
  translator: Translator<MessageKey>,
  platform: PlatformKind = 'macos'
): string[] {
  if (isDtoBaselineLocale(translator.locale) && platform === 'macos') return plan.warnings;
  if (plan.warningMessages && plan.warningMessages.length > 0) {
    return plan.warningMessages.map((msg, idx) =>
      translator.resolveLocalizedMessage(
        withPlatformParams(msg, translator.locale, platform),
        plan.warnings[idx] ?? msg.key
      )
    );
  }
  return plan.warnings;
}

export function localizeSkippedReason(
  entry: Pick<UninstallSkippedEntryDTO, 'reason' | 'reasonMessage'>,
  translator: Translator<MessageKey>
): string {
  if (isDtoBaselineLocale(translator.locale)) return entry.reason;
  return translator.resolveLocalizedMessage(entry.reasonMessage, entry.reason);
}

export function localizeFailureReason(
  failure: Pick<CleanupFailureDTO | UninstallFailureDTO, 'reason' | 'reasonMessage'>,
  translator: Translator<MessageKey>,
  platform: PlatformKind = 'macos'
): string {
  if (isDtoBaselineLocale(translator.locale) && platform === 'macos') return failure.reason;
  return translator.resolveLocalizedMessage(
    withPlatformParams(failure.reasonMessage, translator.locale, platform),
    failure.reason
  );
}

export function localizePackageOutcome(
  outcome: Pick<UninstallPackageOutcomeDTO, 'message' | 'messageDetail'>,
  translator: Translator<MessageKey>
): string {
  if (isDtoBaselineLocale(translator.locale)) return outcome.message;
  return translator.resolveLocalizedMessage(outcome.messageDetail, outcome.message);
}

export function localizeRejectedInventorySourceReason(
  source: Pick<RejectedInventorySourceDTO, 'reason' | 'reasonMessage'>,
  translator: Translator<MessageKey>
): string {
  if (translator.locale === 'zh-CN') return source.reason;
  return translator.resolveLocalizedMessage(source.reasonMessage, source.reason);
}

export function localizeMCPStatusReason(
  server: Pick<MCPServerDTO, 'statusReason' | 'statusReasonMessage' | 'command'>,
  translator: Translator<MessageKey>
): string | undefined {
  const { t, hasKey, resolveLocalizedMessage } = translator;
  const reason = server.statusReason;
  if (!reason) return undefined;
  const key = `inventory.reason.${reason}` as MessageKey;
  if (hasKey(key)) {
    return t(key, { launcher: server.command ?? '' });
  }
  if (server.statusReasonMessage) {
    return resolveLocalizedMessage(server.statusReasonMessage, reason);
  }
  return reason;
}

export function localizeMCPStatus(
  status: MCPServerDTO['status'],
  translator: Translator<MessageKey>
): string {
  return translator.t(`inventory.mcp.status.${status}` as MessageKey);
}

const DEV_CACHE_REASON_KEYS: Readonly<Record<string, MessageKey>> = {
  cliNotFound: 'devCache.reason.cliNotFound',
  processRunning: 'devCache.reason.processRunning',
  envPathProtected: 'devCache.reason.envPathProtected',
  excluded: 'devCache.reason.excluded',
  unverifiedCacheLayout: 'devCache.reason.unverifiedCacheLayout',
  projectProtected: 'devCache.reason.projectProtected',
  snapshotStale: 'devCache.reason.snapshotStale',
  commandTimedOut: 'devCache.reason.commandTimedOut',
  commandFailed: 'devCache.reason.commandFailed',
  trashFailed: 'devCache.reason.trashFailed',
};

const DEV_CACHE_SUB_LABEL_KEYS: Readonly<Record<string, MessageKey>> = {
  _cacache: 'devCache.subLabel._cacache',
  _npx: 'devCache.subLabel._npx',
  _logs: 'devCache.subLabel._logs',
  'registry-cache': 'devCache.subLabel.registry-cache',
  'registry-src': 'devCache.subLabel.registry-src',
  'git-db': 'devCache.subLabel.git-db',
  'git-checkouts': 'devCache.subLabel.git-checkouts',
};

function inferLocaleFromT(t: Translator<MessageKey>['t']): ResolvedLocale {
  const cancel = t('common.cancel');
  if (cancel === 'Cancel') return 'en';
  if (cancel === 'キャンセル') return 'ja';
  return 'zh-CN';
}

export function localizeDevCacheStatusReason(
  reason: string | undefined | null,
  fallbackMessage: string | undefined | null,
  t: Translator<MessageKey>['t'],
  platform: PlatformKind = 'macos',
  locale?: ResolvedLocale
): string | undefined {
  if (reason && hasOwn(DEV_CACHE_REASON_KEYS, reason)) {
    const resolvedLocale = locale ?? inferLocaleFromT(t);
    return t(DEV_CACHE_REASON_KEYS[reason], {
      trash: trashName(platform, resolvedLocale),
      fileManager: fileManagerName(platform, resolvedLocale),
    });
  }
  if (fallbackMessage) return fallbackMessage;
  return reason ?? undefined;
}

export function localizeDevCacheSubLabel(
  subLabelKey: string | undefined | null,
  t: Translator<MessageKey>['t']
): string | undefined {
  if (!subLabelKey) return undefined;
  if (hasOwn(DEV_CACHE_SUB_LABEL_KEYS, subLabelKey)) {
    return t(DEV_CACHE_SUB_LABEL_KEYS[subLabelKey]);
  }
  return subLabelKey;
}

export function localizeError(
  error: unknown,
  translator: Translator<MessageKey>
): string {
  const { t, hasKey, resolveLocalizedMessage } = translator;

  if (error instanceof CoreRpcError) {
    if (error.localizedMessage) {
      return resolveLocalizedMessage(error.localizedMessage, error.message);
    }
    if (error.errorName) {
      const rpcKey = `rpc.error.${error.errorName}`;
      if (hasKey(rpcKey)) {
        return t(rpcKey);
      }
    }
    return error.message || t('common.unknownError');
  }

  // Raw Tauri HostError object thrown directly by `invoke(...)`
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
    const candidate = error as {
      code?: unknown;
      params?: Record<string, string | number>;
      message?: unknown;
      data?: { localizedMessage?: { key: string; params?: Record<string, string | number> }; name?: string };
    };
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return resolveLocalizedMessage(
        { key: candidate.code, params: candidate.params },
        candidate.message
      );
    }
    if (candidate.data?.localizedMessage && typeof candidate.message === 'string') {
      return resolveLocalizedMessage(candidate.data.localizedMessage, candidate.message);
    }
    if (typeof candidate.message === 'string' && candidate.message) {
      return candidate.message;
    }
  }

  if (typeof error === 'string' && error) return error;
  if (error instanceof Error && error.message) return error.message;
  return t('common.unknownError');
}
