import { useI18n } from '../i18n';

interface SafeCleanModeSwitchProps {
  mode: 'safe' | 'details';
  onChangeMode: (next: 'safe' | 'details') => void;
}

export function SafeCleanModeSwitch({ mode, onChangeMode }: SafeCleanModeSwitchProps) {
  const { t } = useI18n();

  return (
    <div className="safe-clean-mode-switch">
      <div className="segmented-track" role="tablist" aria-label={t('safeClean.mode.overview')}>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'safe'}
          className={`segmented-btn ${mode === 'safe' ? 'active' : ''}`}
          onClick={mode === 'safe' ? undefined : () => onChangeMode('safe')}
          data-testid="safe-clean-mode-overview"
        >
          {t('safeClean.mode.overview')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'details'}
          className={`segmented-btn ${mode === 'details' ? 'active' : ''}`}
          onClick={mode === 'details' ? undefined : () => onChangeMode('details')}
          data-testid="safe-clean-mode-details"
        >
          {t('safeClean.mode.details')}
        </button>
      </div>
    </div>
  );
}
