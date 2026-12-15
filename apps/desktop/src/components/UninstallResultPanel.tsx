import { AlertTriangle, CheckCircle2, Copy, ShieldCheck, XCircle } from 'lucide-react';
import {
  localizeFailureReason,
  localizePackageOutcome,
  localizeSkippedReason,
  localizeUninstallEntryName,
  useI18n,
} from '../i18n';
import { abbreviatePath, trashRestoreHint } from '../lib/format';
import { RECOMMENDATION_TEXT } from '../lib/theme';
import type { PlatformKind, UninstallExecuteResponse } from '../rpc/types';

export interface UninstallResultPanelProps {
  executionResult: UninstallExecuteResponse;
  didUninstall: boolean;
  platform: PlatformKind;
  onCopyText: (text: string) => void;
  onClose: (didUninstall: boolean) => void;
}

export function UninstallResultPanel({
  executionResult,
  didUninstall,
  platform,
  onCopyText,
  onClose,
}: UninstallResultPanelProps) {
  const { locale, t, translator } = useI18n();
  const { result } = executionResult;

  return (
    <>
      {result.trashed.length > 0 && (
        <div
          style={{
            padding: 10,
            borderRadius: 10,
            background: 'var(--surface-selected-recommended)',
            border: '1px solid color-mix(in srgb, var(--fill-recommended) 28%, transparent)',
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            fontSize: 12,
            color: 'var(--text-secondary)',
          }}
        >
          <ShieldCheck size={15} style={{ color: RECOMMENDATION_TEXT.recommended, flexShrink: 0 }} />
          <span>{trashRestoreHint(platform, locale)}</span>
        </div>
      )}

      {result.packageOutcomes.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12.5, fontWeight: 600 }}>
            {result.packageOutcomes.some((o) => o.entry.isNativeUninstaller)
              ? t('uninstall.externalOutcomesTitle')
              : t('uninstall.pkgOutcomesTitle')}
          </div>
          <div className="glass-card" style={{ borderRadius: 10, overflow: 'hidden' }}>
            {result.packageOutcomes.map((outcome, idx) => (
              <div
                key={outcome.entry.id}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '8px 10px',
                  borderBottom:
                    idx < result.packageOutcomes.length - 1 ? '1px solid var(--divider)' : 'none',
                }}
              >
                {outcome.success ? (
                  <CheckCircle2
                    size={14}
                    style={{ color: RECOMMENDATION_TEXT.recommended, flexShrink: 0, marginTop: 2 }}
                  />
                ) : (
                  <XCircle
                    size={14}
                    style={{ color: RECOMMENDATION_TEXT.notRecommended, flexShrink: 0, marginTop: 2 }}
                  />
                )}
                <div style={{ flex: 1, minWidth: 0, fontSize: 12 }}>
                  <div style={{ fontWeight: 600 }}>
                    {localizeUninstallEntryName(outcome.entry, locale)}
                  </div>
                  <div className="mono-num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                    {outcome.commandLine}
                  </div>
                  <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
                    {localizePackageOutcome(outcome, translator)}
                  </div>
                </div>
                {!outcome.success && (
                  <button
                    type="button"
                    className="row-action-btn"
                    title={t('uninstall.copyUninstallCmd')}
                    onClick={() => onCopyText(outcome.commandLine)}
                  >
                    <Copy size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {(result.failed.length > 0 || result.skipped.length > 0) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12.5, fontWeight: 600, color: RECOMMENDATION_TEXT.notRecommended }}>
            {t('uninstall.unprocessedHeading', {
              count: result.failed.length + result.skipped.length,
            })}
          </div>
          <div
            className="glass-card"
            style={{ borderRadius: 10, overflow: 'hidden', maxHeight: 160, overflowY: 'auto' }}
          >
            {[
              ...result.failed.map((item) => ({
                entry: item.entry,
                reason: localizeFailureReason(item, translator, platform),
              })),
              ...result.skipped.map((item) => ({
                entry: item.entry,
                reason: localizeSkippedReason(item, translator),
              })),
            ].map((item, idx, arr) => (
              <div
                key={`${item.entry.id}-${idx}`}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '8px 10px',
                  borderBottom: idx < arr.length - 1 ? '1px solid var(--divider)' : 'none',
                  fontSize: 12,
                }}
              >
                <AlertTriangle
                  size={13}
                  style={{ color: RECOMMENDATION_TEXT.notRecommended, flexShrink: 0, marginTop: 2 }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    {localizeUninstallEntryName(item.entry, locale)}
                  </div>
                  {item.entry.path && (
                    <div className="mono-num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                      {abbreviatePath(item.entry.path, platform)}
                    </div>
                  )}
                  <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{item.reason}</div>
                </div>
                {item.entry.path && (
                  <button
                    type="button"
                    className="row-action-btn"
                    title={t('fullTitleModal.copyPath')}
                    onClick={() => onCopyText(item.entry.path!)}
                  >
                    <Copy size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button
          type="button"
          className="btn-glow-primary"
          onClick={() => onClose(didUninstall)}
          data-testid="uninstall-done-btn"
        >
          {didUninstall ? t('uninstall.done') : t('common.close')}
        </button>
      </div>
    </>
  );
}
