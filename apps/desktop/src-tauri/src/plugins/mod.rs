mod fs_store;
mod installer;
mod models;
mod registry;
mod verify;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::HostError;

pub use self::fs_store::plugins_root_for_host;
pub use self::models::{
    FileDigest, PluginInstallResult, PluginRegistry, PluginStateFile, PluginStateRecord,
    RegistryFetchResponse, RegistryPluginEntry, RegistryPluginIcons,
};
pub use self::verify::{sha256_hex, validate_plugin_id, verify_registry_signature};

#[cfg(test)]
#[allow(unused_imports)]
use self::fs_store::{
    format_unix_secs_rfc3339, is_symlink_or_reparse, lock_plugin_mutations, now_rfc3339_utc,
    plugins_root_from_env, read_bounded_regular_file, remove_path_safely, write_file_atomic,
    StagingDir,
};
#[cfg(test)]
#[allow(unused_imports)]
use self::models::{FetchError, PackManifestHeader, RegistryCacheFile};
#[cfg(test)]
#[allow(unused_imports)]
use self::verify::{
    base64_encode, decode_hex, extract_url_directory_prefix, extract_url_origin, is_valid_png,
    is_valid_sha256_hex, max_bytes_for_file, normalize_url_with_lowercase_origin,
    pinned_registry_public_key, png_to_data_url, url_matches_trusted_prefix, validate_base_url,
    validate_url_scheme,
};
#[cfg(not(test))]
use self::verify::pinned_registry_public_key;

pub const OFFICIAL_REGISTRY_URL: &str =
    "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/registry.json";

/// Raw Ed25519 public key (hex) that signs `registry.json` in `ai-cleaner-plugins`
/// (`registry.json.sig`, produced by `scripts/sign-registry.py`).
pub const REGISTRY_PUBLIC_KEY_HEX: &str =
    "db5a3cffdc3dea3f63e3b309136f1118a53d2c5e20c54e5b05086a9a95ee7701";
pub(super) const MAX_SIGNATURE_BYTES: usize = 1024;

pub const ALLOWED_PACK_FILES: &[&str] = &[
    "manifest.json",
    "logo.png",
    "logo-light.png",
    "logo-dark.png",
    "i18n/en.json",
    "i18n/zh-CN.json",
    "i18n/ja.json",
];

pub const MAX_MANIFEST_BYTES: usize = 256 * 1024;
pub const MAX_ASSET_BYTES: usize = 128 * 1024;
pub(super) const MAX_REGISTRY_BYTES: usize = 4 * 1024 * 1024;
pub(super) const MAX_STATE_BYTES: usize = 4 * 1024 * 1024;
pub(super) const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const ICON_HYDRATION_BUDGET: Duration = Duration::from_secs(15);
pub(super) const ICON_HYDRATION_CONCURRENCY: usize = 6;
pub(super) const REGISTRY_CACHE_TTL: Duration = Duration::from_secs(300);
pub(super) const PNG_MAGIC: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

pub(super) const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

#[cfg(test)]
type MockResponder =
    std::sync::Arc<dyn Fn(&str) -> Result<Vec<u8>, String> + Send + Sync + 'static>;

pub struct PluginManager {
    plugins_root: PathBuf,
    registry_url: String,
    allow_loopback_http: bool,
    /// When set, `registry.json` must carry a valid detached Ed25519 signature at `<url>.sig`.
    registry_public_key: Option<[u8; 32]>,
    #[cfg(test)]
    mock_responder: Option<MockResponder>,
}

impl PluginManager {
    pub fn for_host() -> Result<Self, HostError> {
        Ok(Self::for_local_storage(plugins_root_for_host()?))
    }

    fn for_local_storage(plugins_root: PathBuf) -> Self {
        Self {
            plugins_root,
            registry_url: OFFICIAL_REGISTRY_URL.to_string(),
            allow_loopback_http: false,
            registry_public_key: Some(pinned_registry_public_key()),
            #[cfg(test)]
            mock_responder: None,
        }
    }

    #[cfg(test)]
    pub fn with_http_registry(plugins_root: PathBuf, registry_url: String) -> Self {
        Self {
            plugins_root,
            registry_url,
            allow_loopback_http: true,
            registry_public_key: None,
            mock_responder: None,
        }
    }

    #[cfg(test)]
    pub fn with_mock_transport(
        plugins_root: PathBuf,
        registry_url: String,
        responder: MockResponder,
    ) -> Self {
        Self {
            plugins_root,
            registry_url,
            allow_loopback_http: false,
            registry_public_key: None,
            mock_responder: Some(responder),
        }
    }

    #[cfg(test)]
    pub(super) fn with_registry_public_key(mut self, public_key: [u8; 32]) -> Self {
        self.registry_public_key = Some(public_key);
        self
    }
}

#[tauri::command]
pub async fn plugins_fetch_registry(
    force_refresh: Option<bool>,
) -> Result<RegistryFetchResponse, HostError> {
    let manager = PluginManager::for_host()?;
    manager
        .fetch_registry(force_refresh.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn plugins_install_from_registry(
    plugin_id: String,
) -> Result<PluginInstallResult, HostError> {
    let manager = PluginManager::for_host()?;
    manager.install_from_registry(&plugin_id).await
}

#[tauri::command]
pub async fn plugins_import_local(source_path: String) -> Result<PluginInstallResult, HostError> {
    let manager = PluginManager::for_host()?;
    manager.import_local(Path::new(&source_path))
}

#[tauri::command]
pub async fn plugins_remove(plugin_id: String) -> Result<(), HostError> {
    let manager = PluginManager::for_host()?;
    manager.remove(&plugin_id)
}
