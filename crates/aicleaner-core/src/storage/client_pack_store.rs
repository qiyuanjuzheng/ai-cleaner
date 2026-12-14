use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::models::{InventorySourceKind, LocalizedMessage};
use crate::platform::{
    DataDirectoryLock, FileKind, HostPlatformAdapter, PlatformAdapter, PlatformPath,
};
use crate::storage::io::{CoreStorageError, CoreStorageIO};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginTrustTier {
    OfficialRegistry,
    LocalUnverified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginKind {
    Client,
    Extension,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginLoadStatus {
    Active,
    Disabled,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpConfigFormat {
    Json,
    Jsonc,
    Toml,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeclaredInventorySource {
    pub kind: InventorySourceKind,
    pub path: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::utilities::deserialize_non_null_option"
    )]
    pub format: Option<McpConfigFormat>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::utilities::deserialize_non_null_option"
    )]
    pub servers: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStateRecord {
    pub enabled: bool,
    pub trust_tier: PluginTrustTier,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_at: Option<String>,
}

impl Default for PluginStateRecord {
    fn default() -> Self {
        Self {
            enabled: true,
            trust_tier: PluginTrustTier::LocalUnverified,
            manifest_sha256: None,
            installed_at: None,
        }
    }
}

/// Lenient decoding: missing `enabled` defaults to `true`, unknown or missing `trustTier`
/// defaults to `LocalUnverified`, and unknown fields are ignored.
impl<'de> Deserialize<'de> for PluginStateRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => return Err(serde::de::Error::custom("expected plugin state object")),
        };
        let enabled = obj
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let trust_tier = obj
            .get("trustTier")
            .and_then(Value::as_str)
            .and_then(|s| match s {
                "officialRegistry" => Some(PluginTrustTier::OfficialRegistry),
                "localUnverified" => Some(PluginTrustTier::LocalUnverified),
                _ => None,
            })
            .unwrap_or(PluginTrustTier::LocalUnverified);
        let manifest_sha256 = obj
            .get("manifestSha256")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let installed_at = obj
            .get("installedAt")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        Ok(Self {
            enabled,
            trust_tier,
            manifest_sha256,
            installed_at,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStateFile {
    pub schema_version: i32,
    pub plugins: BTreeMap<String, PluginStateRecord>,
}

impl Default for PluginStateFile {
    fn default() -> Self {
        Self {
            schema_version: 1,
            plugins: BTreeMap::new(),
        }
    }
}

/// Lenient decoding: missing `schemaVersion` defaults to `1`, missing `plugins` defaults to `{}`,
/// malformed individual entries are skipped rather than discarding valid entries, and unknown keys are ignored.
impl<'de> Deserialize<'de> for PluginStateFile {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => return Err(serde::de::Error::custom("expected plugin state file object")),
        };
        let schema_version = obj
            .get("schemaVersion")
            .and_then(Value::as_i64)
            .and_then(|v| i32::try_from(v).ok())
            .unwrap_or(1);
        let mut plugins = BTreeMap::new();
        if let Some(Value::Object(map)) = obj.get("plugins") {
            for (k, v) in map {
                if let Ok(rec) = serde_json::from_value::<PluginStateRecord>(v.clone()) {
                    plugins.insert(k.clone(), rec);
                }
            }
        }
        Ok(Self {
            schema_version,
            plugins,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginLocaleRuleCopy {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
}

impl<'de> Deserialize<'de> for PluginLocaleRuleCopy {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => return Err(serde::de::Error::custom("expected rule copy object")),
        };
        Ok(Self {
            display_name: obj
                .get("displayName")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            explanation: obj
                .get("explanation")
                .and_then(Value::as_str)
                .map(ToString::to_string),
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginLocaleBundle {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protected_summary: Option<String>,
    pub rules: BTreeMap<String, PluginLocaleRuleCopy>,
    pub install_entries: BTreeMap<String, String>,
}

/// Lenient decoding: optional fields default to `None`, missing rule/install maps default to `{}`.
impl<'de> Deserialize<'de> for PluginLocaleBundle {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => return Err(serde::de::Error::custom("expected locale bundle object")),
        };
        let rules = obj
            .get("rules")
            .and_then(|v| serde_json::from_value::<BTreeMap<String, PluginLocaleRuleCopy>>(v.clone()).ok())
            .unwrap_or_default();
        let install_entries = obj
            .get("installEntries")
            .and_then(|v| serde_json::from_value::<BTreeMap<String, String>>(v.clone()).ok())
            .unwrap_or_default();
        Ok(Self {
            name: obj.get("name").and_then(Value::as_str).map(ToString::to_string),
            description: obj
                .get("description")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            protected_summary: obj
                .get("protectedSummary")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            rules,
            install_entries,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedPluginRule {
    #[serde(rename = "ruleID")]
    pub rule_id: String,
    pub path: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_message: Option<LocalizedMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginSnapshot {
    pub id: String,
    pub kind: PluginKind,
    #[serde(rename = "extendsClientID", default, skip_serializing_if = "Option::is_none")]
    pub extends_client_id: Option<String>,
    pub version: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub description: String,
    pub enabled: bool,
    pub status: PluginLoadStatus,
    pub trust_tier: PluginTrustTier,
    pub tampered: bool,
    pub rule_count: usize,
    #[serde(default)]
    pub dropped_rules: Vec<DroppedPluginRule>,
    pub has_uninstall: bool,
    pub uninstall_active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<String>,
    #[serde(rename = "logoDataURL", default, skip_serializing_if = "Option::is_none")]
    pub logo_data_url: Option<String>,
    #[serde(rename = "logoLightDataURL", default, skip_serializing_if = "Option::is_none")]
    pub logo_light_data_url: Option<String>,
    #[serde(rename = "logoDarkDataURL", default, skip_serializing_if = "Option::is_none")]
    pub logo_dark_data_url: Option<String>,
    #[serde(default)]
    pub locales: BTreeMap<String, PluginLocaleBundle>,
    #[serde(default)]
    pub inventory_sources: Vec<DeclaredInventorySource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<LocalizedMessage>,
}

pub struct ClientPackValidation;

impl ClientPackValidation {
    pub const ALLOWED_RELATIVE_PATHS: &'static [&'static str] = &[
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

    const PNG_MAGIC_HEADER: &'static [u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

    const WINDOWS_RESERVED_NAMES: &'static [&'static str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];

    /// Validates a plugin ID against `^[a-z0-9][a-z0-9-]{1,38}$` and rejects Windows reserved device names.
    pub fn is_valid_plugin_id(id: &str) -> bool {
        let bytes = id.as_bytes();
        if !(2..=39).contains(&bytes.len()) {
            return false;
        }
        if !Self::is_lowercase_ascii_alphanumeric(bytes[0]) {
            return false;
        }
        if !bytes[1..]
            .iter()
            .all(|&b| Self::is_lowercase_ascii_alphanumeric(b) || b == b'-')
        {
            return false;
        }
        !Self::WINDOWS_RESERVED_NAMES.contains(&id)
    }

    /// Validates a `#RRGGBB` CSS hex color string (`^#[0-9A-Fa-f]{6}$`).
    pub fn is_valid_hex_color(raw: &str) -> bool {
        let bytes = raw.as_bytes();
        bytes.len() == 7
            && bytes[0] == b'#'
            && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
    }

    /// Checks that `data` starts with the 8-byte PNG file signature.
    pub fn is_valid_png(data: &[u8]) -> bool {
        data.len() >= Self::PNG_MAGIC_HEADER.len()
            && &data[..Self::PNG_MAGIC_HEADER.len()] == Self::PNG_MAGIC_HEADER
    }

    pub fn is_portable_component(name: &str) -> bool {
        let bytes = name.as_bytes();
        (2..=64).contains(&bytes.len())
            && bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            && bytes.iter().any(|b| b.is_ascii_alphanumeric())
    }

    #[inline]
    fn is_lowercase_ascii_alphanumeric(b: u8) -> bool {
        b.is_ascii_lowercase() || b.is_ascii_digit()
    }
}

/// Manages local client-pack storage (`plugins/installed/` and `plugins/plugins-state.json`)
/// with strict symlink/reparse-point rejection, file-whitelist enforcement, and bounded reads.
/// 1:1 port of Swift `ClientPackStore`.
#[derive(Clone)]
pub struct ClientPackStore {
    platform: Arc<dyn PlatformAdapter>,
    plugins_root: PathBuf,
}

impl ClientPackStore {
    const MAX_STATE_FILE_BYTES: usize = 4 * 1024 * 1024;

    pub fn default_host() -> Self {
        Self::new(Arc::new(HostPlatformAdapter::new()), None)
    }

    pub fn new(platform: Arc<dyn PlatformAdapter>, plugins_root: Option<PathBuf>) -> Self {
        let root = plugins_root.unwrap_or_else(|| platform.user_data_directory().join("plugins"));
        let normalized = PlatformPath::to_path_buf(&PlatformPath::normalize_path(&root));
        Self {
            platform,
            plugins_root: normalized,
        }
    }

    pub fn platform(&self) -> &dyn PlatformAdapter {
        self.platform.as_ref()
    }

    pub fn plugins_root(&self) -> &Path {
        &self.plugins_root
    }

    pub fn installed_root(&self) -> PathBuf {
        self.plugins_root.join("installed")
    }

    pub fn state_file_path(&self) -> PathBuf {
        self.plugins_root.join("plugins-state.json")
    }

    pub fn state_lock_file_path(&self) -> PathBuf {
        self.plugins_root.join("plugins-state.lock")
    }

    /// Loads `plugins-state.json` leniently; returns an empty v1 state file when missing, non-regular, or corrupt.
    pub fn load_state(&self) -> PluginStateFile {
        let state_path = self.state_file_path();
        if self
            .platform
            .identity(&state_path)
            .is_ok_and(|id| id.kind == FileKind::Regular)
        {
            if let Some(data) =
                self.read_bounded_regular_file(&state_path, Self::MAX_STATE_FILE_BYTES)
            {
                if let Ok(decoded) = serde_json::from_slice::<PluginStateFile>(&data) {
                    return decoded;
                }
            }
        }
        PluginStateFile::default()
    }

    /// Atomically writes `plugins-state.json` via temporary write + replace, creating parent directories if needed.
    pub fn save_state(&self, state: &PluginStateFile) -> Result<(), CoreStorageError> {
        CoreStorageIO::write_json(state, &self.state_file_path())
    }

    /// Updates a plugin's enabled flag while preserving existing trust/hash/install metadata, then persists atomically.
    /// Acquires the shared cross-process `plugins-state.lock` to serialize against host install/remove mutations.
    pub fn set_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginStateFile, CoreStorageError> {
        self.with_state_file_lock(|| {
            let mut state = self.load_state();
            if let Some(existing) = state.plugins.get_mut(plugin_id) {
                existing.enabled = enabled;
            } else {
                state.plugins.insert(
                    plugin_id.to_string(),
                    PluginStateRecord {
                        enabled,
                        trust_tier: PluginTrustTier::LocalUnverified,
                        manifest_sha256: None,
                        installed_at: None,
                    },
                );
            }
            self.save_state(&state)?;
            Ok(state)
        })
    }

    fn with_state_file_lock<T>(
        &self,
        body: impl FnOnce() -> Result<T, CoreStorageError>,
    ) -> Result<T, CoreStorageError> {
        let lock_path = self.state_lock_file_path();
        let mut acquired = None;
        for attempt in 0..200 {
            if let Ok(lock) = DataDirectoryLock::acquire_at(&lock_path) {
                acquired = Some(lock);
                break;
            }
            if attempt < 199 {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        let _guard = acquired.ok_or_else(|| {
            CoreStorageError::Io(std::io::Error::new(
                std::io::ErrorKind::WouldBlock,
                "failed to acquire plugins-state.lock",
            ))
        })?;
        body()
    }

    /// Lists direct child directories under `installed/` sorted by directory name.
    /// Strictly requires `identity.kind == Directory` and skips regular files, symlinks, and Windows reparse points.
    pub fn installed_plugin_directories(&self) -> Vec<PathBuf> {
        let installed = self.installed_root();
        if !self
            .platform
            .identity(&installed)
            .is_ok_and(|id| id.kind == FileKind::Directory)
        {
            return Vec::new();
        }
        let Ok(entries) = self.platform.contents_of_directory(&installed) else {
            return Vec::new();
        };
        let mut dirs: Vec<PathBuf> = entries
            .into_iter()
            .filter(|entry| {
                self.platform
                    .identity(entry)
                    .is_ok_and(|id| id.kind == FileKind::Directory)
            })
            .collect();
        dirs.sort_by(|a, b| {
            let a_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(a));
            let b_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(b));
            a_name.cmp(&b_name)
        });
        dirs
    }

    /// Reads a whitelisted pack file up to `max_bytes`.
    /// Rejects non-whitelisted paths, symlinks/reparse points (including intermediate directories), and oversized files.
    pub fn read_whitelisted_file(
        &self,
        pack_dir: &Path,
        relative_path: &str,
        max_bytes: usize,
    ) -> Option<Vec<u8>> {
        if !ClientPackValidation::ALLOWED_RELATIVE_PATHS.contains(&relative_path) {
            return None;
        }
        if !self
            .platform
            .identity(pack_dir)
            .is_ok_and(|id| id.kind == FileKind::Directory)
        {
            return None;
        }

        let components: Vec<&str> = relative_path.split('/').filter(|s| !s.is_empty()).collect();
        if components.is_empty() {
            return None;
        }

        let mut current = pack_dir.to_path_buf();
        for &component in &components[..components.len() - 1] {
            current.push(component);
            if !self
                .platform
                .identity(&current)
                .is_ok_and(|id| id.kind == FileKind::Directory)
            {
                return None;
            }
        }

        current.push(components[components.len() - 1]);
        if !self
            .platform
            .identity(&current)
            .is_ok_and(|id| id.kind == FileKind::Regular)
        {
            return None;
        }

        self.read_bounded_regular_file(&current, max_bytes)
    }

    fn read_bounded_regular_file(&self, path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
        let mut reader = self.platform.open_read_only_regular_file(path)?;
        let limit = max_bytes.saturating_add(1);
        let mut buffer = Vec::new();
        while buffer.len() < limit {
            match reader.read_up_to(limit - buffer.len()) {
                Some(chunk) if !chunk.is_empty() => buffer.extend_from_slice(&chunk),
                _ => break,
            }
        }
        if buffer.is_empty() {
            if let Some(size) = reader.seek_to_end() {
                if size > 0 {
                    return None;
                }
            }
        }
        if buffer.len() > max_bytes {
            return None;
        }
        Some(buffer)
    }
}
