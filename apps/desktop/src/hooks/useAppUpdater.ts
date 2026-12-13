import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useI18n } from '../i18n';
import type { UpdateAvailableResult, UpdateCheckStatus } from '../components/UpdateModal';

export const AUTO_UPDATE_CHECK_DELAY_MS = 4000;

interface UseAppUpdaterOptions {
  updatesEnabled: boolean;
  isBusy: boolean;
  setErrorBanner: (message: string | null) => void;
  showToast: (message: string, durationMs?: number) => void;
}

export function useAppUpdater({
  updatesEnabled,
  isBusy,
  setErrorBanner,
  showToast,
}: UseAppUpdaterOptions) {
  const { t, localizeError } = useI18n();
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateAvailableResult | null>(null);
  const [isInstallingUpdate, setIsInstallingUpdate] = useState(false);
  const autoUpdateCheckFiredRef = useRef(false);

  const handleCheckUpdates = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (!updatesEnabled || isBusy || isUpdating || isInstallingUpdate) return;
      setErrorBanner(null);
      setIsUpdating(true);
      try {
        const result = await invoke<UpdateCheckStatus>('check_for_updates');
        if (result.status === 'update-available') {
          setUpdateInfo(result);
        } else if (result.status === 'up-to-date') {
          if (!silent) showToast(t('app.update.upToDate', { version: result.currentVersion }));
        } else if (!silent) {
          showToast(t('app.update.noEndpoints'));
        }
      } catch (error) {
        if (silent) return;
        setErrorBanner(
          typeof error === 'object' && error !== null && 'code' in error
            ? localizeError(error)
            : typeof error === 'string'
              ? error
              : t('app.update.checkFailedFallback'),
        );
      } finally {
        setIsUpdating(false);
      }
    },
    [isBusy, isInstallingUpdate, isUpdating, localizeError, setErrorBanner, showToast, t, updatesEnabled],
  );

  useEffect(() => {
    if (!updatesEnabled || autoUpdateCheckFiredRef.current) return;
    const timer = setTimeout(() => {
      if (autoUpdateCheckFiredRef.current) return;
      autoUpdateCheckFiredRef.current = true;
      void handleCheckUpdates({ silent: true });
    }, AUTO_UPDATE_CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [handleCheckUpdates, updatesEnabled]);

  const handleInstallUpdate = useCallback(async () => {
    if (!updateInfo || isInstallingUpdate) return;
    setErrorBanner(null);
    setIsInstallingUpdate(true);
    try {
      if (updateInfo.manualDownload) {
        await invoke('open_releases_page');
        setUpdateInfo(null);
      } else {
        await invoke('install_update');
      }
    } catch (error) {
      setErrorBanner(
        typeof error === 'object' && error !== null && 'code' in error
          ? localizeError(error)
          : typeof error === 'string'
            ? error
            : t('app.update.installFailedFallback'),
      );
    } finally {
      setIsInstallingUpdate(false);
    }
  }, [isInstallingUpdate, localizeError, setErrorBanner, t, updateInfo]);

  return {
    isUpdating,
    updateInfo,
    setUpdateInfo,
    isInstallingUpdate,
    handleCheckUpdates,
    handleInstallUpdate,
  };
}
