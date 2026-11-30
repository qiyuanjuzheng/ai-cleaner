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

const TIER_LABEL: Record<UninstallTier, string> = {
  app: '应用本体与命令行工具',
  residual: '缓存、日志与系统残留',
  userData: '聊天会话与用户数据',
  credentials: '配置、登录态与主数据库',
};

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
  const trash = trashName(platform);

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
        setPreviewError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    },
    [client.id, onPreview]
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
  const nameMatches = confirmNameInput.trim() === client.name;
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
      setExecuteError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExecuting(false);
    }
  };

  const didUninstall = Boolean(
    executionResult &&
      (executionResult.result.trashed.length > 0 ||
        executionResult.result.packageOutcomes.some((o) => o.success))
  );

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
                ? 'var(--surface-selected-recommended)'
                : 'color-mix(in srgb, var(--fill-risk) 16%, transparent)',
              border: executionResult ? '1px solid var(--border-rim)' : '1px solid var(--danger-glow)',
              color: executionResult ? RECOMMENDATION_TEXT.recommended : 'var(--text-risk)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {executionResult ? (
              executionResult.result.hasFailures ? (
                <AlertTriangle size={20} />
              ) : (
                <CheckCircle2 size={20} />
              )
            ) : (
              <Trash2 size={20} />
            )}
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            <h3 style={{ margin: '0 0 3px', fontSize: 17, fontWeight: 700 }}>
              {executionResult ? `已完成卸载 ${client.name}` : `卸载 ${client.name}`}
            </h3>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {executionResult ? (
                <>
                  已移入{trash}{' '}
                  <strong className="mono-num">{executionResult.result.trashed.length}</strong> 项，释放{' '}
                  <strong className="mono-num" style={{ color: RECOMMENDATION_TEXT.recommended }}>
                    {formatBytes(executionResult.result.freedBytes)}
                  </strong>
                  {executionResult.result.packageOutcomes.length > 0 && (
                    <>
                      {' · '}包管理器步骤{' '}
                      <strong className="mono-num">
                        {executionResult.result.packageOutcomes.filter((o) => o.success).length}/
                        {executionResult.result.packageOutcomes.length}
                      </strong>
                    </>
                  )}
                </>
              ) : loadingPreview ? (
                <span>正在检查安装位置与运行状态…</span>
              ) : plan ? (
                <>
                  共 <strong className="mono-num">{plan.entries.length}</strong> 项，预计释放{' '}
                  <strong className="mono-num" style={{ color: RECOMMENDATION_TEXT.recommended }}>
                    {formatBytes(plan.totalBytes)}
                  </strong>
                </>
              ) : (
                <span>未能生成卸载计划</span>
              )}
            </div>
          </div>
        </div>

        {/* Result view */}
        {executionResult ? (
          <>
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
              <span>{trashRestoreHint(platform)}</span>
            </div>

            {executionResult.result.packageOutcomes.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>包管理器执行结果</div>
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
                        <div style={{ fontWeight: 600 }}>{outcome.entry.displayName}</div>
                        <div className="mono-num" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                          {outcome.commandLine}
                        </div>
                        <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{outcome.message}</div>
                      </div>
                      {!outcome.success && (
                        <button
                          type="button"
                          className="row-action-btn"
                          title="复制卸载命令"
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
                  未能处理的条目（{executionResult.result.failed.length + executionResult.result.skipped.length}）
                </div>
                <div
                  className="glass-card"
                  style={{ borderRadius: 10, overflow: 'hidden', maxHeight: 160, overflowY: 'auto' }}
                >
                  {[...executionResult.result.failed, ...executionResult.result.skipped].map((item, idx, arr) => (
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
                        <div style={{ fontWeight: 600 }}>{item.entry.displayName}</div>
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
                          title="复制路径"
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
                {didUninstall ? '完成' : '关闭'}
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
                <span style={{ fontWeight: 600 }}>应用本体 + 缓存、日志与系统残留</span>
                <span style={{ fontSize: 11, color: 'var(--text-tertiary)', marginLeft: 'auto' }}>默认包含</span>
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
                  <span style={{ fontWeight: 500 }}>同时移走聊天会话与用户数据</span>
                  <span style={{ display: 'block', fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                    默认保留；勾选后将把历史会话与任务记录一并移入{trash}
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
                    彻底清除配置、登录态与主数据库
                  </span>
                  <span style={{ display: 'block', fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                    高风险：移走客户端数据根目录，重新安装后需重新登录和配置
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
                  重试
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
                    <span style={{ flex: 1 }}>{blocker.message}</span>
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
                    <span>重新检测</span>
                  </button>
                </div>
              </div>
            )}

            {/* Warnings */}
            {plan && plan.warnings.length > 0 && (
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
                {plan.warnings.map((warning, idx) => (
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
                <Loader2 size={15} className="spin" />
                <span>正在计算卸载清单…</span>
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
                        <strong>{TIER_LABEL[group.tier]}</strong>
                        <span className="mono-num" style={{ color: 'var(--text-secondary)' }}>
                          {group.entries.length} 项{group.bytes > 0 ? ` · ${formatBytes(group.bytes)}` : ''}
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
                                {entry.isPackage ? (
                                  <Terminal size={13} />
                                ) : entry.kind === 'appBundle' ? (
                                  <Package size={13} />
                                ) : entry.isDirectory ? (
                                  <Folder size={13} />
                                ) : (
                                  <FileText size={13} />
                                )}
                              </span>
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                                  <span style={{ fontWeight: 500 }}>{entry.displayName}</span>
                                  {entry.isPackage && (
                                    <span
                                      style={{
                                        fontSize: 10,
                                        padding: '1px 5px',
                                        borderRadius: 4,
                                        background: 'var(--surface-selected-review)',
                                        color: 'var(--text-secondary)',
                                      }}
                                    >
                                      包管理器
                                    </span>
                                  )}
                                </div>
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
                                      title="复制命令"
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
                                {entry.isPackage ? '命令行' : formatBytes(entry.sizeBytes)}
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
                  <span>
                    我已了解配置、登录态与主数据库将被移入{trash}，重新使用需要重新登录与配置
                  </span>
                </label>

                <input
                  type="text"
                  className="search-input"
                  value={confirmNameInput}
                  disabled={isExecuting}
                  onChange={(e) => setConfirmNameInput(e.target.value)}
                  placeholder={`请输入「${client.name}」以确认彻底清除`}
                  aria-label="输入客户端名称以确认彻底清除"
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
                取消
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
                    <Loader2 size={13} className="spin" />
                    <span>正在卸载…</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={13} />
                    <span>确认卸载</span>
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
