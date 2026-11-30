import { CoreRpcError } from '../rpc/client';
import {
  OTHER_AI_TEMP_CLIENT_ID,
  UNATTRIBUTED_TEMP_CLIENT_ID,
  type CleanableItemDTO,
  type CleanupFailureDTO,
  type ResolvedLocale,
  type ScanCategory,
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

const CATEGORY_SAFETY_KEY: Record<ScanCategory, MessageKey> = {
  sessions: 'category.safety.sessions',
  cache: 'category.safety.cache',
  temporary: 'category.safety.temporary',
  logs: 'category.safety.logs',
  custom: 'category.safety.custom',
  protectedData: 'category.safety.protectedData',
};

export function localizeClientName(
  clientId: string,
  fallbackName: string,
  t: Translator<MessageKey>['t']
): string {
  if (clientId === OTHER_AI_TEMP_CLIENT_ID) {
    return t('client.otherAiTemp');
  }
  if (clientId === UNATTRIBUTED_TEMP_CLIENT_ID) {
    return t('client.unattributedTemp');
  }
  return fallbackName;
}

export function localizeProfileDescription(
  profileId: string,
  fallback: string,
  locale: ResolvedLocale
): string {
  if (locale === 'zh-CN') return fallback;
  return EN_PROFILE_COPY[profileId]?.description ?? fallback;
}

export function localizeProfileProtectedSummary(
  profileId: string,
  fallback: string,
  locale: ResolvedLocale
): string {
  if (locale === 'zh-CN') return fallback;
  return EN_PROFILE_COPY[profileId]?.protectedSummary ?? fallback;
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
  const clientName = localizeClientName(item.clientId, item.clientName, t);

  if (locale === 'zh-CN') {
    return {
      displayName: item.displayName,
      preferredTitle: item.preferredTitle,
      safetyNote: item.safetyNote,
      hardProtectionReason: item.hardProtectionReason,
      sourceBadge: item.sourceBadge,
      clientName,
    };
  }

  const ruleCopy = EN_RULE_COPY[item.ruleId];

  // Display name: structured message > built-in rule match (when item name equals rule name / directory mode) > raw
  let displayName = item.displayName;
  if (item.displayNameMessage) {
    displayName = resolveLocalizedMessage(item.displayNameMessage, item.displayName);
  } else if (ruleCopy && !item.isCustom && item.category !== 'sessions' && item.displayName !== item.fileName) {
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

  // Safety note: hardProtection > structured safetyNoteMessage > built-in rule explanation > custom category default > raw
  let safetyNote: string;
  if (hardProtectionReason) {
    safetyNote = hardProtectionReason;
  } else if (item.safetyNoteMessage) {
    safetyNote = resolveLocalizedMessage(item.safetyNoteMessage, item.safetyNote);
  } else if (ruleCopy) {
    safetyNote = ruleCopy.explanation;
  } else if (item.isCustom) {
    safetyNote = t(CATEGORY_SAFETY_KEY[item.category]);
  } else {
    safetyNote = item.safetyNote;
  }

  // Source badge
  let sourceBadge = item.sourceBadge;
  if (item.sourceBadgeKey === 'tmpSystem') {
    sourceBadge = t('items.badge.tmpSystem');
  } else if (item.sourceBadgeKey === 'tmpUser') {
    sourceBadge = t('items.badge.tmpUser');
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
  if (locale === 'zh-CN') return entry.displayName;
  if (EN_INSTALL_ENTRY_NAMES[entry.id]) {
    return EN_INSTALL_ENTRY_NAMES[entry.id];
  }
  if (EN_RULE_COPY[entry.id]) {
    return EN_RULE_COPY[entry.id].displayName;
  }
  // Residue entries derived from scan rules may use `residue-<ruleId>` or `<ruleId>`
  if (entry.id.startsWith('residue-')) {
    const ruleId = entry.id.slice('residue-'.length);
    if (EN_RULE_COPY[ruleId]) {
      return EN_RULE_COPY[ruleId].displayName;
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
