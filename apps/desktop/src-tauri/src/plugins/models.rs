use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDigest {
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegistryPluginEntry {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extends_client_id: Option<String>,
    pub version: String,
    pub min_core_version: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description_en: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<String>,
    pub platforms: Vec<String>,
    pub has_uninstall: bool,
    pub files: BTreeMap<String, FileDigest>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginRegistry {
    pub registry_version: String,
    pub generated_at: String,
    pub base_url: String,
    pub plugins: Vec<RegistryPluginEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RegistryCacheFile {
    pub(super) cached_at: String,
    pub(super) registry: PluginRegistry,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegistryPluginIcons {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo_light_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo_dark_data_url: Option<String>,
}

impl RegistryPluginIcons {
    pub(super) fn is_empty(&self) -> bool {
        self.logo_data_url.is_none()
            && self.logo_light_data_url.is_none()
            && self.logo_dark_data_url.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegistryFetchResponse {
    pub registry: PluginRegistry,
    pub from_cache: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_at: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub plugin_icons: BTreeMap<String, RegistryPluginIcons>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallResult {
    pub id: String,
    pub version: String,
    pub trust_tier: String,
    pub manifest_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginStateRecord {
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default = "default_trust_tier")]
    pub trust_tier: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_at: Option<String>,
}

fn default_enabled() -> bool {
    true
}

fn default_trust_tier() -> String {
    "localUnverified".to_string()
}

fn default_state_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginStateFile {
    #[serde(default = "default_state_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PackManifestHeader {
    pub(super) id: String,
    pub(super) version: String,
}

pub(super) enum FetchError {
    TooLarge { max_bytes: usize },
    Transport(String),
}
