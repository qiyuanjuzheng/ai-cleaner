import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  Folder,
  Loader2,
  Package,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  localizeError,
  localizeFailureReason,
  localizePackageOutcome,
  localizeSkippedReason,
  localizeUninstallBlocker,
  localizeUninstallEntryName,
  localizeUninstallWarnings,
  useI18n,
} from '../i18n';
import type { MessageKey } from '../i18n';
import { abbreviatePath, formatBytes, trashName, trashRestoreHint } from '../lib/format';
import { RECOMMENDATION_TEXT } from '../lib/theme';
import type {
  ClientSummaryDTO,
  PlatformKind,
  UninstallEntryDTO,
  UninstallExecuteResponse,
  UninstallPreviewResponse,
  UninstallTier,
} from '../rpc/types';
import type { PresenceInjectedProps } from './Presence';

interface UninstallDialogProps extends PresenceInjectedProps {
  client: ClientSummaryDTO;
  platform: PlatformKind;
  onPreview: (params: {
    clientId: string;
    includeUserData: boolean;
    includeCredentials: boolean;
  }) => Promise<UninstallPreviewResponse>;
  onExecute: (params: {
    confirmationToken: string;
    acknowledgedDataLoss: boolean;
  }) => Promise<UninstallExecuteResponse>;
  onCopyText: (text: string) => void;
  onClose: (didUninstall: boolean) => void;
}

const TIER_ORDER: UninstallTier[] = ['app', 'residual', 'userData', 'credentials'];

const TIER_LABEL_KEY: Record<UninstallTier, MessageKey> = {
  app: 'uninstall.tier.app',
  residual: 'uninstall.tier.residual',
  userData: 'uninstall.tier.userData',
  credentials: 'uninstall.tier.credentials',
};

function renderUninstallEntryIcon(entry: UninstallEntryDTO) {
  if (entry.isPackage) return <Terminal size={13} />;
  if (entry.kind === 'appBundle') return <Package size={13} />;
  if (entry.isDirectory) return <Folder size={13} />;
  return <FileText size={13} />;
}

export function UninstallDialog({
  client,
  platform,
  onPreview,
  onExecute,
  onCopyText,
  onClose,
  'data-state': dataState,
  onAnimationEnd,
}: UninstallDialogProps) {
  const { t, locale, translator, localizeClientName } = useI18n();
  const displayClientName = localizeClientName(client.id, client.name);
  const [includeUserData, setIncludeUserData] = useState(false);
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [acknowledgedDataLoss, setAcknowledgedDataLoss] = useState(false);
  const [confirmNameInput, setConfirmNameInput] = useState('');

  const [loadingPreview, setLoadingPreview] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<UninstallPreviewResponse | null>(null);

  const [isExecuting, setIsExecuting] = useState(false);
  const [executeError, setExecuteError] = useState<string | null>(null);
  const [executionResult, setExecutionResult] = useState<UninstallExecuteResponse | null>(null);

  const requestSeqRef = useRef(0);
  const trash = trashName(platform, locale);

  const loadPreview = useCallback(
    async (userData: boolean, credentials: boolean) => {
      const seq = ++requestSeqRef.current;
      setLoadingPreview(true);
      setPreviewError(null);
      setExecuteError(null);
      try {
        const res = await onPreview({
          clientId: client.id,
          includeUserData: userData,
          includeCredentials: credentials,
        });
        if (seq !== requestSeqRef.current) return;
        setPreview(res);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setPreview(null);
        setPreviewError(localizeError(err, translator));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    },
    [client.id, onPreview, translator]
  );

  useEffect(() => {
    void loadPreview(includeUserData, includeCredentials);
  }, [includeUserData, includeCredentials, loadPreview]);

  const handleToggleUserData = (checked: boolean) => {
    setIncludeUserData(checked);
    if (!checked) {
      setIncludeCredentials(false);
      setAcknowledgedDataLoss(false);
      setConfirmNameInput('');
    }
  };

  const handleToggleCredentials = (checked: boolean) => {
    setIncludeCredentials(checked);
    if (checked) {
      setIncludeUserData(true);
    } else {
      setAcknowledgedDataLoss(false);
      setConfirmNameInput('');
    }
  };

  const plan = preview?.plan ?? null;

  const groupedEntries = useMemo(() => {
    if (!plan) return [];
    const byTier = new Map<UninstallTier, UninstallEntryDTO[]>();
    for (const entry of plan.entries) {
      const list = byTier.get(entry.tier) ?? [];
      list.push(entry);
      byTier.set(entry.tier, list);
    }
    return TIER_ORDER.map((tier) => {
      const entries = byTier.get(tier) ?? [];
      const bytes = entries.reduce((sum, item) => sum + item.sizeBytes, 0);
      return { tier, entries, bytes };
    }).filter((g) => g.entries.length > 0);
  }, [plan]);

  const needsCredentialsConfirm = Boolean(plan?.includeCredentials);
  const nameMatches = confirmNameInput.trim() === displayClientName;
  const canConfirm =
    !loadingPreview &&
    !isExecuting &&
    Boolean(preview?.confirmationToken) &&
    Boolean(plan?.isExecutable) &&
    (!needsCredentialsConfirm || (acknowledgedDataLoss && nameMatches));

  const handleConfirm = async () => {
    if (!preview?.confirmationToken || !canConfirm) return;
    setIsExecuting(true);
    setExecuteError(null);
    try {
      const res = await onExecute({
        confirmationToken: preview.confirmationToken,
        acknowledgedDataLoss: needsCredentialsConfirm ? acknowledgedDataLoss : false,
      });
      setExecutionResult(res);
    } catch (err) {
      setExecuteError(localizeError(err, translator));
    } finally {
      setIsExecuting(false);
    }
  };

  const didUninstall = Boolean(
    executionResult &&
      (executionResult.result.trashed.length > 0 ||
        executionResult.result.packageOutcomes.some((o) => o.success))
  );
  const wasNativeCancelled = Boolean(
    executionResult &&
      !didUninstall &&
      executionResult.result.packageOutcomes.some(
        (o) => !o.success && o.messageDetail?.key === 'core.uninstall.nativeUninstallerCancelled'
      )
  );
  const resultIsSuccess = Boolean(
    executionResult && didUninstall && !executionResult.result.hasFailures
  );
  const headerTitle = !executionResult
    ? t('uninstall.title', { client: displayClientName })
    : !didUninstall
      ? t(wasNativeCancelled ? 'uninstall.titleCancelled' : 'uninstall.titleFailed', {
          client: displayClientName,
        })
      : executionResult.result.hasFailures
        ? t('uninstall.titlePartial', { client: displayClientName })
        : t('uninstall.titleDone', { client: displayClientName });
  const localizedWarnings = plan ? localizeUninstallWarnings(plan, translator, platform) : [];

  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={() => !isExecuting && onClose(didUninstall)}
      data-testid="uninstall-dialog"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <div
        className="modal-panel motion-modal-panel"
        style={{ maxWidth: 560 }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div
            style={{
              width: 46,
              height: 46,
              borderRadius: '50%',
              background: executionResult
                ? resultIsSuccess
                  ? 'var(--surface-selected-recommended)'
                  : 'var(--surface-selected-review)'
                : 'color-mix(in srgb, var(--fill-risk) 16%, transparent)',
              border: executionResult ? '1px solid var(--border-rim)' : '1px solid var(--danger-glow)',
              color: executionResult
                ? resultIsSuccess
                  ? RECOMMENDATION_TEXT.recommended
                  : RECOMMENDATION_TEXT.reviewSuggested
                : 'var(--text-risk)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {executionResult ? (
              resultIsSuccess ? (
                <CheckCircle2 size={20} />
              ) : (
                <AlertTriangle size={20} />
              )
            ) : (
              <Trash2 size={20} />
            )}
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            <h3 style={{ margin: '0 0 3px', fontSize: 17, fontWeight: 700 }}>
              {headerTitle}
            </h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {executionResult ? (
                !didUninstall ? (
                  <span>{t('uninstall.resultNothingRemoved')}</span>
                ) : (
                  <>
                    {t('uninstall.resultTrashedPrefix', { trash })}{' '}
                    <strong className="mono-num">{executionResult.result.trashed.length}</strong>{' '}
                    {t('uninstall.resultTrashedMid', { count: executionResult.result.trashed.length })}{' '}
                    <strong className="mono-num" style={{ color: RECOMMENDATION_TEXT.recommended }}>
                      {formatBytes(executionResult.result.freedBytes)}
                    </strong>
                    {executionResult.result.packageOutcomes.length > 0 && (
                      <>
                        {' · '}
                        {executionResult.result.packageOutcomes.some((o) => o.entry.isNativeUninstaller)
                          ? t('uninstall.resultNativeStep')
                          : t('uninstall.resultPkgStep')}{' '}
                        <strong className="mono-num">
                          {executionResult.result.packageOutcomes.filter((o) => o.success).length}/
                          {executionResult.result.packageOutcomes.length}
                        </strong>
                      </>
                    )}
                  </>
                )
              ) : loadingPreview ? (
                <span>{t('uninstall.checkingStatus')}</span>
              ) : plan ? (
                <>
                  {t('uninstall.planSummaryPrefix')}{' '}
                  <strong className="mono-num">{plan.entries.length}</strong>{' '}
                  {t('uninstall.planSummaryMid', { count: plan.entries.length })}{' '}
                  <strong className="mono-num" style={{ color: RECOMMENDATION_TEXT.recommended }}>
                    {formatBytes(plan.totalBytes)}
                  </strong>
                </>
              ) : (
                <span>{t('uninstall.planFailed')}</span>
              )}
            </div>
          </div>
        </div>

        {/* Result view */}
        {executionResult ? (
          <>
            {executionResult.result.trashed.length > 0 && (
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

            {executionResult.result.packageOutcomes.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                  {executionResult.result.packageOutcomes.some((o) => o.entry.isNativeUninstaller)
                    ? t('uninstall.externalOutcomesTitle')
                    : t('uninstall.pkgOutcomesTitle')}
                </div>
                <div className="glass-card" style={{ borderRadius: 10, overflow: 'hidden' }}>
                  {executionResult.result.packageOutcomes.map((outcome, idx) => (
                    <div
                      key={outcome.entry.id}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        padding: '8px 10px',
                        borderBottom:
                          idx < executionResult.result.packageOutcomes.length - 1
                            ? '1px solid var(--divider)'
                            : 'none',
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

            {(executionResult.result.failed.length > 0 || executionResult.result.skipped.length > 0) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: RECOMMENDATION_TEXT.notRecommended }}>
                  {t('uninstall.unprocessedHeading', {
                    count: executionResult.result.failed.length + executionResult.result.skipped.length,
                  })}
                </div>
                <div
                  className="glass-card"
                  style={{ borderRadius: 10, overflow: 'hidden', maxHeight: 160, overflowY: 'auto' }}
                >
                  {[
                    ...executionResult.result.failed.map((item) => ({
                      entry: item.entry,
                      reason: localizeFailureReason(item, translator, platform),
                    })),
                    ...executionResult.result.skipped.map((item) => ({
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
        ) : (
          <>
            {/* Scope toggles */}
            <div
              className="glass-card"
              style={{ borderRadius: 11, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 9 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                <span
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    background: 'var(--fill-recommended)',
                    color: 'var(--text-on-accent)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <Check size={11} strokeWidth={3} />
                </span>
                <span style={{ fontWeight: 600 }}>{t('uninstall.baseScopeTitle')}</span>
                <span style={{ fontSize: 11, color: 'var(--text-tertiary)', marginLeft: 'auto' }}>
                  {t('uninstall.includedByDefault')}
                </span>
              </div>

              <label
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  fontSize: 12.5,
                  cursor: isExecuting ? 'not-allowed' : 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={includeUserData}
                  disabled={isExecuting}
                  onChange={(e) => handleToggleUserData(e.target.checked)}
                  data-testid="uninstall-toggle-userdata"
                  style={{ marginTop: 2 }}
                />
                <span>
                  <span style={{ fontWeight: 500 }}>{t('uninstall.includeUserDataTitle')}</span>
                  <span style={{ display: 'block', fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                    {t('uninstall.includeUserDataHint', { trash })}
                  </span>
                </span>
              </label>

              <label
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  fontSize: 12.5,
                  cursor: isExecuting ? 'not-allowed' : 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={includeCredentials}
                  disabled={isExecuting}
                  onChange={(e) => handleToggleCredentials(e.target.checked)}
                  data-testid="uninstall-toggle-credentials"
                  style={{ marginTop: 2 }}
                />
                <span>
                  <span
                    style={{
                      fontWeight: 600,
                      color: includeCredentials ? RECOMMENDATION_TEXT.notRecommended : 'var(--text-primary)',
                    }}
                  >
                    {t('uninstall.includeCredsTitle')}
                  </span>
                  <span style={{ display: 'block', fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                    {t('uninstall.includeCredsHint')}
                  </span>
                </span>
              </label>
            </div>

            {/* Preview / execute errors */}
            {(previewError || executeError) && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--surface-selected-risk)',
                  border: '1px solid color-mix(in srgb, var(--fill-risk) 42%, transparent)',
                  color: 'var(--text-primary)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  fontSize: 12,
                }}
                role="alert"
              >
                <span>{executeError ?? previewError}</span>
                <button
                  type="button"
                  className="btn-subtle-pill"
                  onClick={() => void loadPreview(includeUserData, includeCredentials)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}

            {/* Blockers */}
            {plan && plan.blockers.length > 0 && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 11,
                  background: 'var(--surface-selected-review)',
                  border: '1px solid color-mix(in srgb, var(--fill-review) 42%, transparent)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  fontSize: 12,
                }}
                data-testid="uninstall-blockers"
              >
                {plan.blockers.map((blocker, idx) => (
                  <div key={`${blocker.kind}-${idx}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                    <AlertTriangle size={15} style={{ color: 'var(--fill-review)', flexShrink: 0, marginTop: 1 }} />
                    <span style={{ flex: 1 }}>
                      {locale === 'zh-CN' ? blocker.message : localizeUninstallBlocker(blocker, t)}
                    </span>
                  </div>
                ))}
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn-subtle-pill"
                    disabled={loadingPreview}
                    onClick={() => void loadPreview(includeUserData, includeCredentials)}
                    data-testid="uninstall-recheck-btn"
                  >
                    <RefreshCw size={12} />
                    <span>{t('uninstall.repreview')}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Warnings */}
            {plan && localizedWarnings.length > 0 && (
              <div
                style={{
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: needsCredentialsConfirm
                    ? 'var(--surface-selected-risk)'
                    : 'var(--surface-selected-recommended)',
                  border: needsCredentialsConfirm
                    ? '1px solid color-mix(in srgb, var(--fill-risk) 42%, transparent)'
                    : '1px solid color-mix(in srgb, var(--fill-recommended) 28%, transparent)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                }}
              >
                {localizedWarnings.map((warning, idx) => (
                  <div key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: 7 }}>
                    <ShieldAlert
                      size={14}
                      style={{
                        color: needsCredentialsConfirm
                          ? RECOMMENDATION_TEXT.notRecommended
                          : RECOMMENDATION_TEXT.recommended,
                        flexShrink: 0,
                        marginTop: 1,
                      }}
                    />
                    <span>{warning}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Entries list */}
            {loadingPreview ? (
              <div
                style={{
                  padding: '28px 0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  color: 'var(--text-secondary)',
                  fontSize: 13,
                }}
              >
                <Loader2 size={15} className="spin-icon" />
                <span>{t('uninstall.calculatingPlan')}</span>
              </div>
            ) : (
              plan &&
              groupedEntries.length > 0 && (
                <div
                  style={{ maxHeight: 240, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}
                  data-testid="uninstall-entry-list"
                >
                  {groupedEntries.map((group) => (
                    <div key={group.tier} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                        <strong>{t(TIER_LABEL_KEY[group.tier])}</strong>
                        <span className="mono-num" style={{ color: 'var(--text-secondary)' }}>
                          {t('common.itemsCount', { count: group.entries.length })}
                          {group.bytes > 0 ? ` · ${formatBytes(group.bytes)}` : ''}
                        </span>
                      </div>

                      <div className="glass-card" style={{ borderRadius: 10, overflow: 'hidden' }}>
                        {group.entries.map((entry, idx) => {
                          const isDanger = entry.tier === 'credentials';
                          return (
                            <div
                              key={entry.id}
                              style={{
                                display: 'flex',
                                alignItems: 'flex-start',
                                gap: 8,
                                padding: '7px 10px',
                                borderBottom: idx < group.entries.length - 1 ? '1px solid var(--divider)' : 'none',
                                background: isDanger ? 'var(--surface-selected-risk)' : 'transparent',
                              }}
                            >
                              <span
                                style={{
                                  color: isDanger ? RECOMMENDATION_TEXT.notRecommended : 'var(--text-secondary)',
                                  marginTop: 2,
                                  flexShrink: 0,
                                }}
                              >
                                {renderUninstallEntryIcon(entry)}
                              </span>
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                                  <span style={{ fontWeight: 500 }}>
                                    {localizeUninstallEntryName(entry, locale)}
                                  </span>
                                  {(entry.isPackage || entry.isNativeUninstaller) && (
                                    <span
                                      style={{
                                        fontSize: 10,
                                        padding: '1px 5px',
                                        borderRadius: 4,
                                        background: 'var(--surface-selected-review)',
                                        color: 'var(--text-secondary)',
                                      }}
                                    >
                                      {entry.isNativeUninstaller
                                        ? t('uninstall.nativeUninstallerTag')
                                        : t('uninstall.packageTag')}
                                    </span>
                                  )}
                                </div>
                                {entry.isNativeUninstaller && entry.path && (
                                  <div
                                    className="mono-num"
                                    style={{
                                      fontSize: 11,
                                      color: 'var(--text-tertiary)',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    }}
                                    title={entry.path}
                                  >
                                    {abbreviatePath(entry.path, platform)}
                                  </div>
                                )}
                                {entry.commandLine ? (
                                  <div
                                    className="mono-num"
                                    style={{
                                      fontSize: 11,
                                      color: 'var(--text-tertiary)',
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 6,
                                    }}
                                  >
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {entry.commandLine}
                                    </span>
                                    <button
                                      type="button"
                                      className="row-action-btn"
                                      title={t('uninstall.copyCmd')}
                                      onClick={() => onCopyText(entry.commandLine!)}
                                    >
                                      <Copy size={11} />
                                    </button>
                                  </div>
                                ) : (
                                  entry.path && (
                                    <div
                                      className="mono-num"
                                      style={{
                                        fontSize: 11,
                                        color: 'var(--text-tertiary)',
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                      }}
                                      title={entry.path}
                                    >
                                      {abbreviatePath(entry.path, platform)}
                                    </div>
                                  )
                                )}
                              </div>
                              <span
                                className="mono-num"
                                style={{ fontSize: 12, color: 'var(--text-secondary)', flexShrink: 0 }}
                              >
                                {entry.isPackage ? t('uninstall.cliLabel') : formatBytes(entry.sizeBytes)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )
            )}

            {/* Credentials double confirmation */}
            {needsCredentialsConfirm && plan?.isExecutable && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 11,
                  background: 'var(--surface-selected-risk)',
                  border: '1px solid color-mix(in srgb, var(--fill-risk) 42%, transparent)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  fontSize: 12,
                }}
                data-testid="uninstall-credentials-confirm"
              >
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={acknowledgedDataLoss}
                    disabled={isExecuting}
                    onChange={(e) => setAcknowledgedDataLoss(e.target.checked)}
                    data-testid="uninstall-ack-dataloss"
                    style={{ marginTop: 2 }}
                  />
                  <span>{t('uninstall.credsAck', { trash })}</span>
                </label>

                <input
                  type="text"
                  className="search-input"
                  value={confirmNameInput}
                  disabled={isExecuting}
                  onChange={(e) => setConfirmNameInput(e.target.value)}
                  placeholder={t('uninstall.typeNamePlaceholder', { client: displayClientName })}
                  aria-label={t('uninstall.typeNameAria')}
                  data-testid="uninstall-confirm-name-input"
                  style={{ width: '100%' }}
                />
              </div>
            )}

            {/* Footer actions */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn-subtle-pill"
                disabled={isExecuting}
                onClick={() => onClose(false)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn-glow-danger"
                disabled={!canConfirm}
                onClick={() => void handleConfirm()}
                data-testid="uninstall-confirm-btn"
              >
                {isExecuting ? (
                  <>
                    <Loader2 size={13} className="spin-icon" />
                    <span>{t('uninstall.executing')}</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={13} />
                    <span>{t('uninstall.confirm')}</span>
                  </>
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
