import { useCallback, useRef, useState } from 'react';
import { setPluginLocaleCatalog, useI18n } from '../i18n';
import { setPluginBrandingCatalog } from '../lib/theme';
import {
  fetchPluginRegistry,
  importLocalPlugin,
  installRegistryPlugin,
  pickLocalPluginSource,
  removeInstalledPlugin,
  type PluginRegistryEntry,
  type RegistryFetchResponse,
} from '../lib/pluginHost';
import { isTauriRuntime, type CoreClient } from '../rpc/client';
import type { BuiltInClientPackDTO, InstalledPluginDTO } from '../rpc/types';

interface UsePluginsManagerOptions {
  core: CoreClient;
  onError: (err: unknown) => void;
  onPluginInactive: (nextPlugins: InstalledPluginDTO[], removedOrDisabledId?: string) => void;
  onInvalidateInventory: () => void;
}

export function usePluginsManager({
  core,
  onError,
  onPluginInactive,
  onInvalidateInventory,
}: UsePluginsManagerOptions) {
  const { t } = useI18n();
  const [plugins, setPlugins] = useState<InstalledPluginDTO[]>([]);
  const [builtInClients, setBuiltInClients] = useState<BuiltInClientPackDTO[]>([]);
  const [loadingPlugins, setLoadingPlugins] = useState(false);
  const [registryResponse, setRegistryResponse] = useState<RegistryFetchResponse | null>(null);
  const [loadingRegistry, setLoadingRegistry] = useState(false);
  const [registryError, setRegistryError] = useState<unknown>(null);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const registryFetchedOnceRef = useRef(false);

  const applyPluginCatalogs = useCallback((nextPlugins: InstalledPluginDTO[]) => {
    setPlugins(nextPlugins);
    setPluginBrandingCatalog(nextPlugins);
    setPluginLocaleCatalog(nextPlugins);
  }, []);

  const refreshPlugins = useCallback(
    async (silent = false) => {
      if (typeof core.listPlugins !== 'function') return;
      setLoadingPlugins(true);
      try {
        const res = await core.listPlugins();
        if (res && Array.isArray(res.plugins)) {
          applyPluginCatalogs(res.plugins);
        }
        if (res && Array.isArray(res.builtInClients)) {
          setBuiltInClients(res.builtInClients);
        }
      } catch (err) {
        if (!silent) {
          onError(err);
        }
      } finally {
        setLoadingPlugins(false);
      }
    },
    [applyPluginCatalogs, core, onError],
  );

  const handleRefreshRegistry = useCallback(async (forceRefresh: boolean) => {
    if (!forceRefresh && registryFetchedOnceRef.current) return;
    registryFetchedOnceRef.current = true;
    setLoadingRegistry(true);
    setRegistryError(null);
    try {
      const res = await fetchPluginRegistry(forceRefresh);
      setRegistryResponse(res);
    } catch (err) {
      if (!isTauriRuntime() && !(typeof err === 'object' && err !== null && 'code' in err)) {
        setRegistryError({
          code: 'plugins.hostUnavailable',
          message: 'Community registry and local import are only available in the desktop app.',
        });
      } else {
        setRegistryError(err);
      }
    } finally {
      setLoadingRegistry(false);
    }
  }, []);

  const handleReloadPlugins = useCallback(async () => {
    if (typeof core.reloadPlugins !== 'function') return;
    setLoadingPlugins(true);
    try {
      const res = await core.reloadPlugins();
      if (res && Array.isArray(res.plugins)) {
        applyPluginCatalogs(res.plugins);
        onPluginInactive(res.plugins);
      }
      if (res && Array.isArray(res.builtInClients)) {
        setBuiltInClients(res.builtInClients);
      }
      onInvalidateInventory();
    } catch (err) {
      onError(err);
    } finally {
      setLoadingPlugins(false);
    }
  }, [applyPluginCatalogs, core, onError, onInvalidateInventory, onPluginInactive]);

  const handleTogglePluginEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      if (typeof core.setPluginEnabled !== 'function') return;
      setBusyPluginId(id);
      try {
        const res = await core.setPluginEnabled(id, enabled);
        let nextPlugins: InstalledPluginDTO[] | null = null;
        let nextBuiltIn: BuiltInClientPackDTO[] | null = null;
        if (typeof core.listPlugins === 'function') {
          const listRes = await core.listPlugins();
          if (listRes && Array.isArray(listRes.plugins)) {
            nextPlugins = listRes.plugins;
          }
          if (listRes && Array.isArray(listRes.builtInClients)) {
            nextBuiltIn = listRes.builtInClients;
          }
        }
        if (nextPlugins) {
          applyPluginCatalogs(nextPlugins);
          if (!enabled && res?.plugin) {
            onPluginInactive(nextPlugins, id);
          }
        } else if (res?.plugin) {
          const updatedPlugin = res.plugin;
          setPlugins((prev) => {
            const updated = prev.map((p) => (p.id === id ? updatedPlugin : p));
            setPluginBrandingCatalog(updated);
            setPluginLocaleCatalog(updated);
            return updated;
          });
          if (!enabled) {
            onPluginInactive([updatedPlugin], id);
          }
        }
        if (nextBuiltIn) {
          setBuiltInClients(nextBuiltIn);
        } else if (res?.builtInClient) {
          const updatedBuiltIn = res.builtInClient;
          setBuiltInClients((prev) => prev.map((c) => (c.id === id ? updatedBuiltIn : c)));
        }
        onInvalidateInventory();
      } catch (err) {
        onError(err);
        throw err;
      } finally {
        setBusyPluginId(null);
      }
    },
    [applyPluginCatalogs, core, onError, onInvalidateInventory, onPluginInactive],
  );

  const handleInstallFromRegistry = useCallback(
    async (entry: PluginRegistryEntry) => {
      setBusyPluginId(entry.id);
      try {
        if (!isTauriRuntime()) {
          throw {
            code: 'plugins.hostUnavailable',
            message: 'Community registry and local import are only available in the desktop app.',
          };
        }
        await installRegistryPlugin(entry.id);
        if (typeof core.reloadPlugins === 'function') {
          const res = await core.reloadPlugins();
          if (res && Array.isArray(res.plugins)) {
            applyPluginCatalogs(res.plugins);
          }
        }
        onInvalidateInventory();
      } catch (err) {
        onError(err);
        throw err;
      } finally {
        setBusyPluginId(null);
      }
    },
    [applyPluginCatalogs, core, onError, onInvalidateInventory],
  );

  const handleImportLocalPlugin = useCallback(
    async (mode: 'directory' | 'file'): Promise<boolean> => {
      try {
        if (!isTauriRuntime()) {
          onError({
            code: 'plugins.hostUnavailable',
            message: 'Community registry and local import are only available in the desktop app.',
          });
          return false;
        }
        const title = mode === 'directory' ? t('plugins.importDir') : t('plugins.importFile');
        const sourcePath = await pickLocalPluginSource(mode, title);
        if (!sourcePath) {
          return false;
        }
        setLoadingPlugins(true);
        await importLocalPlugin(sourcePath);
        if (typeof core.reloadPlugins === 'function') {
          const res = await core.reloadPlugins();
          if (res && Array.isArray(res.plugins)) {
            applyPluginCatalogs(res.plugins);
          }
        }
        onInvalidateInventory();
        return true;
      } catch (err) {
        onError(err);
        return false;
      } finally {
        setLoadingPlugins(false);
      }
    },
    [applyPluginCatalogs, core, onError, onInvalidateInventory, t],
  );

  const handleRemovePlugin = useCallback(
    async (id: string) => {
      setBusyPluginId(id);
      try {
        if (!isTauriRuntime()) {
          throw {
            code: 'plugins.hostUnavailable',
            message: 'Community registry and local import are only available in the desktop app.',
          };
        }
        await removeInstalledPlugin(id);
        if (typeof core.reloadPlugins === 'function') {
          const res = await core.reloadPlugins();
          const nextPlugins = res && Array.isArray(res.plugins) ? res.plugins : [];
          applyPluginCatalogs(nextPlugins);
          onPluginInactive(nextPlugins, id);
        } else {
          onPluginInactive([], id);
        }
        onInvalidateInventory();
      } catch (err) {
        onError(err);
        throw err;
      } finally {
        setBusyPluginId(null);
      }
    },
    [applyPluginCatalogs, core, onError, onInvalidateInventory, onPluginInactive],
  );

  return {
    plugins,
    builtInClients,
    loadingPlugins,
    registryResponse,
    loadingRegistry,
    registryError,
    busyPluginId,
    refreshPlugins,
    handleRefreshRegistry,
    handleReloadPlugins,
    handleTogglePluginEnabled,
    handleInstallFromRegistry,
    handleImportLocalPlugin,
    handleRemovePlugin,
  };
}
