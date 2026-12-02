import type { PlatformKind, PluginKind, PluginTrustTier } from '../rpc/types';

export interface PluginRegistryFileDigest {
  readonly sha256: string;
  readonly bytes: number;
}

export interface PluginRegistryEntry {
  readonly id: string;
  readonly kind: PluginKind;
  readonly extendsClientId?: string;
  readonly version: string;
  readonly minCoreVersion: string;
  readonly name: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly description: string;
  readonly descriptionEn?: string;
  readonly accentColor?: string;
  readonly platforms: readonly PlatformKind[];
  readonly hasUninstall: boolean;
  readonly files: Readonly<Record<string, PluginRegistryFileDigest>>;
}

export interface PluginRegistry {
  readonly registryVersion: string;
  readonly generatedAt: string;
  readonly baseUrl: string;
  readonly plugins: readonly PluginRegistryEntry[];
}

export interface RegistryPluginIcons {
  readonly logoDataUrl?: string;
  readonly logoLightDataUrl?: string;
  readonly logoDarkDataUrl?: string;
}

export interface RegistryFetchResponse {
  readonly registry: PluginRegistry;
  readonly fromCache: boolean;
  readonly cachedAt?: string;
  readonly pluginIcons?: Readonly<Record<string, RegistryPluginIcons>>;
}

export interface PluginInstallResult {
  readonly id: string;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly manifestSha256: string;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__ !== 'undefined';
}

export async function fetchPluginRegistry(forceRefresh?: boolean): Promise<RegistryFetchResponse> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<RegistryFetchResponse>('plugins_fetch_registry', {
    forceRefresh: Boolean(forceRefresh),
  });
}

export async function installRegistryPlugin(pluginId: string): Promise<PluginInstallResult> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<PluginInstallResult>('plugins_install_from_registry', { pluginId });
}

export async function importLocalPlugin(sourcePath: string): Promise<PluginInstallResult> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<PluginInstallResult>('plugins_import_local', { sourcePath });
}

export async function removeInstalledPlugin(pluginId: string): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke<void>('plugins_remove', { pluginId });
}

export async function pickLocalPluginSource(
  mode: 'directory' | 'file',
  title?: string
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open(
    mode === 'directory'
      ? {
          directory: true,
          multiple: false,
          ...(title ? { title } : {}),
        }
      : {
          directory: false,
          multiple: false,
          filters: [{ name: 'Client Pack Manifest', extensions: ['json'] }],
          ...(title ? { title } : {}),
        }
  );
  return typeof selected === 'string' ? selected : null;
}
