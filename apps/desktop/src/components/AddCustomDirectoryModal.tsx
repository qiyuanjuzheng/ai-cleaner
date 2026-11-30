import { AlertTriangle, FolderOpen, FolderPlus, ShieldOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { categoryDisplayName } from '../lib/format';
import type { CustomDirValidateResponse, PlatformKind, ScanCategory, ScanTargetMode } from '../rpc/types';
import type { PresenceInjectedProps } from './Presence';

interface AddCustomDirectoryModalProps extends PresenceInjectedProps {
  platform: PlatformKind;
  onClose: () => void;
  onPickDirectory: () => Promise<string | null>;
  onValidate: (path: string) => Promise<CustomDirValidateResponse>;
  onSubmit: (params: {
    path: string;
    displayName?: string;
    category: ScanCategory;
    mode: ScanTargetMode;
  }) => Promise<void>;
}

const USER_CATEGORIES: ScanCategory[] = ['custom', 'cache', 'temporary', 'logs', 'sessions'];

export function AddCustomDirectoryModal({
  platform,
  onClose,
  onPickDirectory,
  onValidate,
  onSubmit,
  'data-state': dataState,
  onAnimationEnd,
}: AddCustomDirectoryModalProps) {
  const { locale, t, translator, localizeError } = useI18n();
  const [pathText, setPathText] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [category, setCategory] = useState<ScanCategory>('custom');
  const [mode, setMode] = useState<ScanTargetMode>('children');
  const [validation, setValidation] = useState<CustomDirValidateResponse | null>(null);
  const [validating, setValidating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = pathText.trim();
    if (!trimmed) {
      setValidation(null);
      return;
    }
    let cancelled = false;
    setValidating(true);
    const timer = window.setTimeout(() => {
      void onValidate(trimmed)
        .then((res) => {
          if (!cancelled) {
            setValidation(res);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setValidation({
              allowed: false,
              reason: err instanceof Error ? localizeError(err) : t('customDirModal.validateFailed'),
            });
          }
        })
        .finally(() => {
          if (!cancelled) setValidating(false);
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pathText, onValidate, localizeError, t]);

  const handlePick = async () => {
    const picked = await onPickDirectory();
    if (!picked) return;
    setPathText(picked);
    if (!displayName.trim()) {
      const segments = picked.replace(/[\\/]+$/, '').split(/[\\/]/);
      const last = segments[segments.length - 1];
      if (last) setDisplayName(last);
    }
    setSubmitError(null);
  };

  const canSubmit = Boolean(pathText.trim()) && !validating && !submitting && validation?.allowed === true;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onSubmit({
        path: pathText.trim(),
        displayName: displayName.trim() || undefined,
        category,
        mode,
      });
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? localizeError(err) : t('customDirModal.submitFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const placeholder =
    platform === 'windows'
      ? t('customDirModal.placeholder.windows')
      : platform === 'linux'
        ? t('customDirModal.placeholder.linux')
        : t('customDirModal.placeholder.macos');

  const validationErrorText =
    validation && !validation.allowed
      ? translator.resolveLocalizedMessage(validation.reasonMessage, validation.reason ?? '')
      : '';

  return (
    <div
      className="modal-backdrop motion-modal-backdrop"
      onClick={onClose}
      data-testid="add-custom-dir-modal"
      data-state={dataState}
      onAnimationEnd={onAnimationEnd}
    >
      <form className="modal-panel motion-modal-panel" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            style={{
              width: 42,
              height: 42,
              borderRadius: 11,
              background: 'color-mix(in srgb, var(--fill-recommended) 16%, transparent)',
              border: '1px solid color-mix(in srgb, var(--fill-recommended) 36%, transparent)',
              color: 'var(--text-recommended)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <FolderPlus size={19} />
          </div>
          <div>
            <h3 style={{ margin: '0 0 2px', fontSize: 17, fontWeight: 700 }}>{t('customDirModal.title')}</h3>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {t('customDirModal.subtitle')}
            </div>
          </div>
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontWeight: 600, fontSize: 12.5 }}>{t('customDirModal.pathLabel')}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              value={pathText}
              onChange={(e) => {
                setPathText(e.target.value);
                setSubmitError(null);
              }}
              placeholder={placeholder}
              style={{
                flex: 1,
                height: 34,
                padding: '0 10px',
                borderRadius: 8,
                border: '1px solid var(--border-rim)',
                background: 'var(--surface-1)',
                color: 'var(--text-primary)',
              }}
              data-testid="custom-dir-path-input"
            />
            <button type="button" className="btn-subtle-pill" style={{ height: 34 }} onClick={handlePick}>
              <FolderOpen size={13} />
              <span>{t('customDirModal.browse')}</span>
            </button>
          </div>
        </label>

        {validation && !validation.allowed && validationErrorText && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--surface-selected-risk)',
              color: 'var(--text-risk)',
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              fontSize: 12,
            }}
            data-testid="custom-dir-validation-error"
          >
            <ShieldOff size={14} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{validationErrorText}</span>
          </div>
        )}

        <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontWeight: 600, fontSize: 12.5 }}>{t('customDirModal.nameLabel')}</span>
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder={t('customDirModal.namePlaceholder')}
            style={{
              height: 34,
              padding: '0 10px',
              borderRadius: 8,
              border: '1px solid var(--border-rim)',
              background: 'var(--surface-1)',
              color: 'var(--text-primary)',
            }}
            data-testid="custom-dir-name-input"
          />
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr', gap: 12 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontWeight: 600, fontSize: 12.5 }}>{t('customDirModal.categoryLabel')}</span>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as ScanCategory)}
              style={{
                height: 34,
                padding: '0 8px',
                borderRadius: 8,
                border: '1px solid var(--border-rim)',
                background: 'var(--surface-1)',
                color: 'var(--text-primary)',
              }}
            >
              {USER_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {categoryDisplayName(cat, locale)}
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontWeight: 600, fontSize: 12.5 }}>{t('customDirModal.modeLabel')}</span>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as ScanTargetMode)}
              style={{
                height: 34,
                padding: '0 8px',
                borderRadius: 8,
                border: '1px solid var(--border-rim)',
                background: 'var(--surface-1)',
                color: 'var(--text-primary)',
              }}
            >
              <option value="children">{t('customDirModal.mode.children')}</option>
              <option value="directory">{t('customDirModal.mode.directory')}</option>
            </select>
          </label>
        </div>

        {submitError && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text-risk)', fontSize: 12 }}>
            <AlertTriangle size={14} />
            <span>{submitError}</span>
          </div>
        )}

        <div style={{ height: 1, background: 'var(--divider)' }} />

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
          <button type="button" className="btn-subtle-pill" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn-glow-primary" disabled={!canSubmit} data-testid="submit-custom-dir-btn">
            {submitting ? t('customDirModal.submitting') : t('customDirModal.submit')}
          </button>
        </div>
      </form>
    </div>
  );
}
