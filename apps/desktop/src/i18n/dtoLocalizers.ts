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
  type MCPServerDTO,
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
import { EN_INSTALL_ENTRY_NAMES, EN_PROFILE_COPY, EN_RULE_COPY } from './rules.en.generated';
import type { Translator } from './translator';

interface PluginLocaleOverlay {
  readonly clientNames: Map<string, string>;
  readonly profileDescriptions: Map<string, string>;
  readonly profileProtectedSummaries: Map<string, string>;
  readonly rules: Map<string, PluginLocaleRuleCopyDTO>;
  readonly installEntries: Map<string, string>;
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
  locale?: ResolvedLocale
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
  if (hasOwn(EN_PROFILE_COPY, clientId)) {
    return fallbackName;
  }
  const resolvedLocale: ResolvedLocale = locale ?? (t('common.all') === 'All' ? 'en' : 'zh-CN');
  return pluginLocaleCatalog.get(resolvedLocale)?.clientNames.get(clientId) ?? fallbackName;
}

export function localizeProfileDescription(
  profileId: string,
  fallback: string,
  locale: ResolvedLocale
): string {
  if (hasOwn(EN_PROFILE_COPY, profileId)) {
    return locale === 'en' ? EN_PROFILE_COPY[profileId].description : fallback;
  }
  return pluginLocaleCatalog.get(locale)?.profileDescriptions.get(profileId) ?? fallback;
}

export function localizeProfileProtectedSummary(
  profileId: string,
  fallback: string,
  locale: ResolvedLocale
): string {
  if (hasOwn(EN_PROFILE_COPY, profileId)) {
    return locale === 'en' ? EN_PROFILE_COPY[profileId].protectedSummary : fallback;
  }
  return pluginLocaleCatalog.get(locale)?.profileProtectedSummaries.get(profileId) ?? fallback;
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

  if (locale === 'zh-CN') {
    const pluginRuleCopy = !hasOwn(EN_RULE_COPY, item.ruleId)
      ? pluginLocaleCatalog.get('zh-CN')?.rules.get(item.ruleId)
      : undefined;

    let displayName = item.displayName;
    if (
      !item.displayNameMessage &&
      pluginRuleCopy?.displayName &&
      item.category !== 'sessions' &&
      item.displayName !== item.fileName
    ) {
      displayName = pluginRuleCopy.displayName;
    }

    let preferredTitle = item.preferredTitle;
    if (!item.preferredTitleMessage && !item.sessionTitle && item.preferredTitle === item.displayName) {
      preferredTitle = displayName;
    }

    let safetyNote = item.safetyNote;
    if (!item.hardProtectionReason && !item.safetyNoteMessage && pluginRuleCopy?.explanation) {
      safetyNote = pluginRuleCopy.explanation;
    }

    return {
      displayName,
      preferredTitle,
      safetyNote,
      hardProtectionReason: item.hardProtectionReason,
      sourceBadge: isRepoWorktree ? t('items.badge.repoWorktree') : item.sourceBadge,
      clientName,
    };
  }

  const ruleCopy: PluginLocaleRuleCopyDTO | undefined = hasOwn(EN_RULE_COPY, item.ruleId)
    ? EN_RULE_COPY[item.ruleId]
    : pluginLocaleCatalog.get('en')?.rules.get(item.ruleId);

  // Display name: structured message > built-in/plugin rule match (when item name equals rule name / directory mode) > raw
  let displayName = item.displayName;
  if (item.displayNameMessage) {
    displayName = resolveLocalizedMessage(item.displayNameMessage, item.displayName);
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
    preferredTitle = resolveLocalizedMessage(item.preferredTitleMessage, item.preferredTitle);
  } else if (!item.sessionTitle && item.preferredTitle === item.displayName) {
    preferredTitle = displayName;
  }

  // Hard protection reason
  const hardProtectionReason = item.hardProtectionReason
    ? resolveLocalizedMessage(item.hardProtectionMessage, item.hardProtectionReason)
    : undefined;

  // Safety note: hardProtection > structured safetyNoteMessage > built-in/plugin rule explanation > raw
  let safetyNote: string;
  if (hardProtectionReason) {
    safetyNote = hardProtectionReason;
  } else if (item.safetyNoteMessage) {
    safetyNote = resolveLocalizedMessage(item.safetyNoteMessage, item.safetyNote);
  } else if (ruleCopy?.explanation) {
    safetyNote = ruleCopy.explanation;
  } else {
    safetyNote = item.safetyNote;
  }

  // Source badge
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

  // Built-in static catalogs always take priority over runtime plugin overlays.
  if (hasOwn(EN_INSTALL_ENTRY_NAMES, entry.id)) {
    return locale === 'en' ? EN_INSTALL_ENTRY_NAMES[entry.id] : entry.displayName;
  }
  if (hasOwn(EN_RULE_COPY, entry.id)) {
    return locale === 'en' ? EN_RULE_COPY[entry.id].displayName : entry.displayName;
  }
  if (residueRuleId && hasOwn(EN_RULE_COPY, residueRuleId)) {
    return locale === 'en' ? EN_RULE_COPY[residueRuleId].displayName : entry.displayName;
  }

  const overlay = pluginLocaleCatalog.get(locale);
  if (overlay) {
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

export function localizeUninstallWarnings(
  plan: Pick<UninstallPlanDTO, 'warnings' | 'warningMessages'>,
  translator: Translator<MessageKey>
): string[] {
  if (translator.locale === 'zh-CN') return plan.warnings;
  if (plan.warningMessages && plan.warningMessages.length > 0) {
    return plan.warningMessages.map((msg, idx) =>
      translator.resolveLocalizedMessage(msg, plan.warnings[idx] ?? msg.key)
    );
  }
  return plan.warnings;
}

export function localizeSkippedReason(
  entry: Pick<UninstallSkippedEntryDTO, 'reason' | 'reasonMessage'>,
  translator: Translator<MessageKey>
): string {
  if (translator.locale === 'zh-CN') return entry.reason;
  return translator.resolveLocalizedMessage(entry.reasonMessage, entry.reason);
}

export function localizeFailureReason(
  failure: Pick<CleanupFailureDTO | UninstallFailureDTO, 'reason' | 'reasonMessage'>,
  translator: Translator<MessageKey>
): string {
  if (translator.locale === 'zh-CN') return failure.reason;
  return translator.resolveLocalizedMessage(failure.reasonMessage, failure.reason);
}

export function localizePackageOutcome(
  outcome: Pick<UninstallPackageOutcomeDTO, 'message' | 'messageDetail'>,
  translator: Translator<MessageKey>
): string {
  if (translator.locale === 'zh-CN') return outcome.message;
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

export function localizeDevCacheStatusReason(
  reason: string | undefined | null,
  fallbackMessage: string | undefined | null,
  t: Translator<MessageKey>['t']
): string | undefined {
  if (reason && hasOwn(DEV_CACHE_REASON_KEYS, reason)) {
    return t(DEV_CACHE_REASON_KEYS[reason]);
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
