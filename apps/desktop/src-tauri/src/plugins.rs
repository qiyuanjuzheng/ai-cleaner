use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::HostError;

pub const OFFICIAL_REGISTRY_URL: &str =
    "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/registry.json";

/// Raw Ed25519 public key (hex) that signs `registry.json` in `ai-cleaner-plugins`
/// (`registry.json.sig`, produced by `scripts/sign-registry.py`).
pub const REGISTRY_PUBLIC_KEY_HEX: &str =
    "db5a3cffdc3dea3f63e3b309136f1118a53d2c5e20c54e5b05086a9a95ee7701";
const MAX_SIGNATURE_BYTES: usize = 1024;

fn decode_hex(input: &str) -> Option<Vec<u8>> {
    let bytes = input.trim().as_bytes();
    if bytes.len() % 2 != 0 {
        return None;
    }
    bytes
        .chunks(2)
        .map(|pair| {
            let hi = (pair[0] as char).to_digit(16)?;
            let lo = (pair[1] as char).to_digit(16)?;
            Some((hi * 16 + lo) as u8)
        })
        .collect()
}

/// Verifies `signature_hex` (64-byte Ed25519 signature, hex) over the exact registry bytes.
pub fn verify_registry_signature(
    registry_bytes: &[u8],
    signature_hex: &str,
    public_key: &[u8; 32],
) -> Result<(), String> {
    let signature = decode_hex(signature_hex)
        .filter(|sig| sig.len() == 64)
        .ok_or_else(|| "插件市场索引签名格式无效".to_string())?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key)
        .verify(registry_bytes, &signature)
        .map_err(|_| "插件市场索引签名校验失败".to_string())
}

fn pinned_registry_public_key() -> [u8; 32] {
    let decoded = decode_hex(REGISTRY_PUBLIC_KEY_HEX).expect("valid pinned registry key");
    decoded.try_into().expect("32-byte pinned registry key")
}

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
const MAX_REGISTRY_BYTES: usize = 4 * 1024 * 1024;
const MAX_STATE_BYTES: usize = 4 * 1024 * 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const ICON_HYDRATION_BUDGET: Duration = Duration::from_secs(15);
const ICON_HYDRATION_CONCURRENCY: usize = 6;
const REGISTRY_CACHE_TTL: Duration = Duration::from_secs(300);
const PNG_MAGIC: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);
static PLUGIN_MUTATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_plugin_mutations() -> std::sync::MutexGuard<'static, ()> {
    PLUGIN_MUTATION_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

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
struct RegistryCacheFile {
    cached_at: String,
    registry: PluginRegistry,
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
    fn is_empty(&self) -> bool {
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
struct PackManifestHeader {
    id: String,
    version: String,
}

/// Pure-Rust FIPS 180-4 SHA-256 digest returning a 64-character lowercase hex string.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let compress = |state: &mut [u32; 8], block: &[u8; 64]| {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(hh);
    };

    let mut chunks = data.chunks_exact(64);
    for chunk in &mut chunks {
        let block: &[u8; 64] = chunk.try_into().expect("64-byte chunk");
        compress(&mut h, block);
    }

    let rem = chunks.remainder();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut tail = [0u8; 128];
    tail[..rem.len()].copy_from_slice(rem);
    tail[rem.len()] = 0x80;

    let final_len = if rem.len() < 56 { 64 } else { 128 };
    tail[final_len - 8..final_len].copy_from_slice(&bit_len.to_be_bytes());

    let first_block: &[u8; 64] = tail[..64].try_into().expect("first tail block");
    compress(&mut h, first_block);
    if final_len == 128 {
        let second_block: &[u8; 64] = tail[64..128].try_into().expect("second tail block");
        compress(&mut h, second_block);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

/// Validates a plugin ID against `^[a-z0-9][a-z0-9-]{1,38}$` and rejects Windows reserved names.
pub fn validate_plugin_id(id: &str) -> Result<(), HostError> {
    let bytes = id.as_bytes();
    let valid_shape = (2..=39).contains(&bytes.len())
        && is_lower_ascii_alnum(bytes[0])
        && bytes[1..]
            .iter()
            .all(|&b| is_lower_ascii_alnum(b) || b == b'-');

    if !valid_shape || WINDOWS_RESERVED_NAMES.contains(&id) {
        return Err(HostError::with_params(
            "host.plugins.invalidId",
            json!({ "id": id }),
            format!("无效的插件 ID：{id}"),
        ));
    }
    Ok(())
}

#[inline]
fn is_lower_ascii_alnum(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit()
}

fn max_bytes_for_file(rel_path: &str) -> Option<usize> {
    if !ALLOWED_PACK_FILES.contains(&rel_path) {
        return None;
    }
    if rel_path == "manifest.json" {
        Some(MAX_MANIFEST_BYTES)
    } else {
        Some(MAX_ASSET_BYTES)
    }
}

fn is_valid_png(bytes: &[u8]) -> bool {
    bytes.len() >= PNG_MAGIC.len() && bytes[..PNG_MAGIC.len()] == PNG_MAGIC
}

/// Standard RFC 4648 base64 encoder without external crate dependencies.
fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn png_to_data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", base64_encode(bytes))
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// Resolves the plugins root directory matching Swift `SidecarMain` / `HostPlatformAdapter`.
///
/// When `AI_CLEANER_HOME` is set, `aicleaner-core` (`SidecarMain.swift`) overrides
/// `userDataDirectory()` to `<AI_CLEANER_HOME>/.aicleaner-data` across all platforms,
/// so we resolve `<AI_CLEANER_HOME>/.aicleaner-data/plugins` to share the exact directory.
pub fn plugins_root_for_host() -> Result<PathBuf, HostError> {
    plugins_root_from_env(|key| std::env::var(key).ok())
}

fn plugins_root_from_env<F>(get_env: F) -> Result<PathBuf, HostError>
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(raw_home) = get_env("AI_CLEANER_HOME") {
        let trimmed = raw_home.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed).join(".aicleaner-data").join("plugins"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        let home = get_env("HOME")
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                HostError::new("host.plugins.dataDirUnavailable", "无法确定插件存储目录")
            })?;
        Ok(PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("AICleaner")
            .join("plugins"))
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(local_app_data) = get_env("LOCALAPPDATA").filter(|v| !v.trim().is_empty()) {
            return Ok(PathBuf::from(local_app_data)
                .join("AICleaner")
                .join("plugins"));
        }
        let home = get_env("USERPROFILE")
            .or_else(|| get_env("HOME"))
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                HostError::new("host.plugins.dataDirUnavailable", "无法确定插件存储目录")
            })?;
        Ok(PathBuf::from(home)
            .join("AppData")
            .join("Local")
            .join("AICleaner")
            .join("plugins"))
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        if let Some(xdg_data) = get_env("XDG_DATA_HOME").filter(|v| v.starts_with('/')) {
            return Ok(PathBuf::from(xdg_data).join("aicleaner").join("plugins"));
        }
        let home = get_env("HOME")
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                HostError::new("host.plugins.dataDirUnavailable", "无法确定插件存储目录")
            })?;
        Ok(PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("aicleaner")
            .join("plugins"))
    }
}

fn validate_url_scheme(url: &str, allow_loopback_http: bool) -> bool {
    if url.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    if let Some(rest) = url.strip_prefix("https://") {
        return !rest.is_empty() && !rest.starts_with('/');
    }
    if allow_loopback_http {
        if let Some(rest) = url.strip_prefix("http://127.0.0.1:") {
            return !rest.is_empty();
        }
    }
    false
}

fn extract_url_origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "https" && scheme_lower != "http" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(format!("{scheme_lower}://{}", authority.to_ascii_lowercase()))
}

fn normalize_url_with_lowercase_origin(url: &str) -> Option<String> {
    let origin = extract_url_origin(url)?;
    let (_, rest) = url.split_once("://")?;
    let path_and_rest = match rest.find(['/', '?', '#']) {
        Some(idx) => &rest[idx..],
        None => "",
    };
    Some(format!("{origin}{path_and_rest}"))
}

fn extract_url_directory_prefix(url: &str) -> Option<String> {
    let normalized = normalize_url_with_lowercase_origin(url)?;
    let without_query = normalized.split(['?', '#']).next()?;
    let last_slash = without_query.rfind('/')?;
    // Ensure the slash is after the `scheme://authority` part.
    let scheme_end = without_query.find("://")? + 3;
    if last_slash < scheme_end {
        return Some(format!("{without_query}/"));
    }
    Some(without_query[..=last_slash].to_string())
}

fn url_matches_trusted_prefix(candidate: &str, expected_prefix: &str) -> bool {
    let Some(normalized) = normalize_url_with_lowercase_origin(candidate) else {
        return false;
    };
    let path_only = normalized.split(['?', '#']).next().unwrap_or("");
    if path_only.split('/').any(|seg| seg == "..") {
        return false;
    }
    path_only.starts_with(expected_prefix)
}

fn validate_base_url(
    base_url: &str,
    registry_url: &str,
    allow_loopback_http: bool,
) -> Result<(), String> {
    if !validate_url_scheme(base_url, allow_loopback_http) {
        return Err(format!("不允许的插件仓库地址协议：{base_url}"));
    }
    if !base_url.ends_with('/') {
        return Err(format!("插件仓库 baseUrl 必须以 / 结尾：{base_url}"));
    }
    let expected_prefix = extract_url_directory_prefix(registry_url)
        .ok_or_else(|| format!("无效的插件市场索引地址：{registry_url}"))?;
    if !url_matches_trusted_prefix(base_url, &expected_prefix) {
        return Err(format!(
            "插件仓库 baseUrl 不在受信任的仓库路径前缀下：{base_url}"
        ));
    }
    Ok(())
}

fn assign_icon_slot(
    icons: &mut RegistryPluginIcons,
    rel_path: &str,
    data_url: Option<String>,
) {
    match rel_path {
        "logo.png" => icons.logo_data_url = data_url,
        "logo-light.png" => icons.logo_light_data_url = data_url,
        "logo-dark.png" => icons.logo_dark_data_url = data_url,
        _ => {}
    }
}

async fn download_bytes_bounded(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, FetchError> {
    let mut response = client
        .get(url)
        .header("User-Agent", "ai-cleaner-desktop")
        .send()
        .await
        .map_err(|e| FetchError::Transport(e.to_string()))?;

    if !response.status().is_success() {
        return Err(FetchError::Transport(format!(
            "HTTP 状态码 {}",
            response.status()
        )));
    }

    if let Some(content_len) = response.content_length() {
        if content_len > max_bytes as u64 {
            return Err(FetchError::TooLarge { max_bytes });
        }
    }

    let mut buf = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| FetchError::Transport(e.to_string()))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(FetchError::TooLarge { max_bytes });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn format_unix_secs_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant's civil_from_days algorithm (accurate for all Gregorian dates).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn now_rfc3339_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_secs_rfc3339(secs)
}

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{nanos}-{seq}", std::process::id())
}

fn read_bounded_regular_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, HostError> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == ErrorKind::NotFound {
            HostError::with_params(
                "host.plugins.sourceNotFound",
                json!({ "path": path.to_string_lossy() }),
                format!("文件不存在：{}", path.display()),
            )
        } else {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法读取文件元数据：{e}"),
            )
        }
    })?;
    if is_symlink_or_reparse(&meta) {
        return Err(HostError::with_params(
            "host.plugins.symlinkRejected",
            json!({ "path": path.to_string_lossy() }),
            format!("不允许读取符号链接：{}", path.display()),
        ));
    }
    if !meta.is_file() {
        return Err(HostError::with_params(
            "host.plugins.invalidSourcePath",
            json!({ "path": path.to_string_lossy() }),
            format!("目标不是常规文件：{}", path.display()),
        ));
    }
    if meta.len() > max_bytes as u64 {
        return Err(HostError::with_params(
            "host.plugins.fileTooLarge",
            json!({ "file": path.file_name().and_then(OsStr::to_str).unwrap_or(""), "maxBytes": max_bytes }),
            format!("文件大小超出上限（最大 {max_bytes} 字节）"),
        ));
    }

    let file = File::open(path).map_err(|e| {
        HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("无法打开文件：{e}"),
        )
    })?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    file.take((max_bytes as u64) + 1)
        .read_to_end(&mut buf)
        .map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("读取文件失败：{e}"),
            )
        })?;
    if buf.len() > max_bytes {
        return Err(HostError::with_params(
            "host.plugins.fileTooLarge",
            json!({ "file": path.file_name().and_then(OsStr::to_str).unwrap_or(""), "maxBytes": max_bytes }),
            format!("文件大小超出上限（最大 {max_bytes} 字节）"),
        ));
    }
    Ok(buf)
}

fn write_file_atomic(dest: &Path, data: &[u8]) -> Result<(), HostError> {
    let parent = dest.parent().ok_or_else(|| {
        HostError::new("host.plugins.ioError", "目标文件路径缺少父目录")
    })?;
    fs::create_dir_all(parent).map_err(|e| {
        HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("无法创建目录：{e}"),
        )
    })?;

    if let Ok(meta) = fs::symlink_metadata(dest) {
        if is_symlink_or_reparse(&meta) {
            return Err(HostError::with_params(
                "host.plugins.symlinkRejected",
                json!({ "path": dest.to_string_lossy() }),
                "目标文件为符号链接，已拒绝写入",
            ));
        }
    }

    let file_name = dest
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("file");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", unique_suffix()));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("写入临时文件失败：{e}"),
        ));
    }

    if let Err(e) = fs::rename(&tmp_path, dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("原子替换文件失败：{e}"),
        ));
    }

    Ok(())
}

struct StagingDir {
    path: PathBuf,
    armed: bool,
}

impl StagingDir {
    fn create(plugins_root: &Path, plugin_id: &str) -> Result<Self, HostError> {
        let staging_root = plugins_root.join(".staging");
        fs::create_dir_all(&staging_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件暂存目录：{e}"),
            )
        })?;
        let path = staging_root.join(format!("{plugin_id}-{}", unique_suffix()));
        fs::create_dir_all(&path).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件暂存目录：{e}"),
            )
        })?;
        Ok(Self { path, armed: true })
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn write_whitelisted(&self, rel_path: &str, bytes: &[u8]) -> Result<(), HostError> {
        if !ALLOWED_PACK_FILES.contains(&rel_path) {
            return Err(HostError::with_params(
                "host.plugins.disallowedFile",
                json!({ "file": rel_path }),
                format!("不允许的插件文件：{rel_path}"),
            ));
        }
        let mut dest = self.path.clone();
        for segment in rel_path.split('/') {
            dest.push(segment);
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法创建暂存子目录：{e}"),
                )
            })?;
        }
        fs::write(&dest, bytes).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("写入暂存文件失败：{e}"),
            )
        })
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StagingDir {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

#[cfg(test)]
type MockResponder =
    std::sync::Arc<dyn Fn(&str) -> Result<Vec<u8>, String> + Send + Sync + 'static>;

enum FetchError {
    TooLarge { max_bytes: usize },
    Transport(String),
}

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
    fn with_registry_public_key(mut self, public_key: [u8; 32]) -> Self {
        self.registry_public_key = Some(public_key);
        self
    }

    fn installed_root(&self) -> PathBuf {
        self.plugins_root.join("installed")
    }

    fn state_file_path(&self) -> PathBuf {
        self.plugins_root.join("plugins-state.json")
    }

    fn state_lock_path(&self) -> PathBuf {
        self.plugins_root.join("plugins-state.lock")
    }

    /// Acquires the cross-process advisory file lock (`plugins-state.lock`) shared with
    /// Swift Core's `ClientPackStore` to prevent lost-update races on `plugins-state.json`.
    fn lock_state_file(&self) -> Result<fs::File, HostError> {
        fs::create_dir_all(&self.plugins_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件目录：{e}"),
            )
        })?;
        let lock_path = self.state_lock_path();
        if let Ok(meta) = fs::symlink_metadata(&lock_path) {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(HostError::with_params(
                    "host.plugins.symlinkRejected",
                    json!({ "path": lock_path.to_string_lossy() }),
                    "插件状态锁文件异常，已拒绝访问",
                ));
            }
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|e| {
                HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法打开插件状态锁文件：{e}"),
                )
            })?;
        for attempt in 0..200 {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(fs::TryLockError::WouldBlock) if attempt < 199 => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => {
                    return Err(HostError::with_params(
                        "host.plugins.ioError",
                        json!({ "detail": e.to_string() }),
                        format!("无法获取插件状态文件锁：{e}"),
                    ));
                }
            }
        }
        Err(HostError::new(
            "host.plugins.ioError",
            "等待插件状态文件锁超时",
        ))
    }

    fn registry_cache_path(&self) -> PathBuf {
        self.plugins_root.join("registry-cache.json")
    }

    fn icon_cache_dir(&self) -> PathBuf {
        self.plugins_root.join("icon-cache")
    }

    fn build_http_client(&self) -> Result<reqwest::Client, FetchError> {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let allow_loopback = self.allow_loopback_http;
        let expected_prefix = extract_url_directory_prefix(&self.registry_url);
        let policy = reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("too many redirects");
            }
            let target = attempt.url().as_str();
            if !validate_url_scheme(target, allow_loopback) {
                return attempt.error("redirect to disallowed URL scheme");
            }
            if let Some(ref prefix) = expected_prefix {
                if !url_matches_trusted_prefix(target, prefix) {
                    return attempt.error("redirect outside trusted registry prefix");
                }
            }
            attempt.follow()
        });
        let mut builder = reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(policy);
        if self.allow_loopback_http {
            builder = builder.no_proxy();
        }
        builder
            .build()
            .map_err(|e| FetchError::Transport(format!("创建 HTTP 客户端失败：{e}")))
    }

    async fn fetch_bytes_bounded(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>, FetchError> {
        self.fetch_bytes_with_client(None, url, max_bytes).await
    }

    async fn fetch_bytes_with_client(
        &self,
        shared_client: Option<&reqwest::Client>,
        url: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, FetchError> {
        if !validate_url_scheme(url, self.allow_loopback_http) {
            return Err(FetchError::Transport(format!("不允许的请求协议：{url}")));
        }

        #[cfg(test)]
        if let Some(ref mock) = self.mock_responder {
            let bytes = mock(url).map_err(FetchError::Transport)?;
            if bytes.len() > max_bytes {
                return Err(FetchError::TooLarge { max_bytes });
            }
            return Ok(bytes);
        }

        let owned_client;
        let client = match shared_client {
            Some(c) => c,
            None => {
                owned_client = self.build_http_client()?;
                &owned_client
            }
        };
        download_bytes_bounded(client, url, max_bytes).await
    }

    fn is_valid_icon_digest(digest: &FileDigest) -> bool {
        digest.bytes > 0
            && digest.bytes <= MAX_ASSET_BYTES as u64
            && is_valid_sha256_hex(&digest.sha256)
    }

    fn matches_png_digest(bytes: &[u8], digest: &FileDigest) -> bool {
        bytes.len() as u64 == digest.bytes
            && sha256_hex(bytes) == digest.sha256
            && is_valid_png(bytes)
    }

    fn load_cached_icon_png(&self, digest: &FileDigest) -> Option<Vec<u8>> {
        if !Self::is_valid_icon_digest(digest) {
            return None;
        }
        let path = self.icon_cache_dir().join(format!("{}.png", digest.sha256));
        let bytes = read_bounded_regular_file(&path, MAX_ASSET_BYTES).ok()?;
        if !Self::matches_png_digest(&bytes, digest) {
            return None;
        }
        Some(bytes)
    }

    async fn resolve_registry_icon(
        &self,
        shared_client: Option<&reqwest::Client>,
        base_url: &str,
        plugin_id: &str,
        rel_path: &str,
        digest: &FileDigest,
        allow_network: bool,
    ) -> Option<String> {
        if validate_plugin_id(plugin_id).is_err() || !Self::is_valid_icon_digest(digest) {
            return None;
        }

        if let Some(cached) = self.load_cached_icon_png(digest) {
            return Some(png_to_data_url(&cached));
        }

        if !allow_network {
            return None;
        }

        let file_url = format!("{base_url}{plugin_id}/{rel_path}");
        let bytes = self
            .fetch_bytes_with_client(shared_client, &file_url, MAX_ASSET_BYTES)
            .await
            .ok()?;

        if !Self::matches_png_digest(&bytes, digest) {
            return None;
        }

        let cache_path = self.icon_cache_dir().join(format!("{}.png", digest.sha256));
        let _ = write_file_atomic(&cache_path, &bytes);
        Some(png_to_data_url(&bytes))
    }

    fn prune_unused_icon_cache(&self, active_hashes: &std::collections::BTreeSet<String>) {
        let dir = self.icon_cache_dir();
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            return;
        };
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            return;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(entry_meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_symlink_or_reparse(&entry_meta) || !entry_meta.is_file() {
                continue;
            }
            let keep = path
                .file_name()
                .and_then(OsStr::to_str)
                .and_then(|name| name.strip_suffix(".png"))
                .map(|stem| active_hashes.contains(stem))
                .unwrap_or(false);
            if !keep {
                let _ = fs::remove_file(&path);
            }
        }
    }

    async fn hydrate_registry_icons(
        &self,
        registry: &PluginRegistry,
        allow_network: bool,
    ) -> BTreeMap<String, RegistryPluginIcons> {
        let mut active_hashes = std::collections::BTreeSet::new();
        let mut icons_by_id: BTreeMap<String, RegistryPluginIcons> = BTreeMap::new();

        #[cfg(test)]
        let use_mock_responder = self.mock_responder.is_some();
        #[cfg(not(test))]
        let use_mock_responder = false;

        if use_mock_responder || !allow_network {
            for entry in &registry.plugins {
                let mut icons = RegistryPluginIcons::default();
                for rel_path in ["logo.png", "logo-light.png", "logo-dark.png"] {
                    let Some(digest) = entry.files.get(rel_path) else {
                        continue;
                    };
                    if is_valid_sha256_hex(&digest.sha256) {
                        active_hashes.insert(digest.sha256.clone());
                    }
                    let data_url = self
                        .resolve_registry_icon(
                            None,
                            &registry.base_url,
                            &entry.id,
                            rel_path,
                            digest,
                            allow_network,
                        )
                        .await;
                    assign_icon_slot(&mut icons, rel_path, data_url);
                }
                if !icons.is_empty() {
                    icons_by_id.insert(entry.id.clone(), icons);
                }
            }
            if allow_network {
                self.prune_unused_icon_cache(&active_hashes);
            }
            return icons_by_id;
        }

        let shared_client = self.build_http_client().ok();
        let mut pending_downloads: Vec<(String, &'static str, FileDigest)> = Vec::new();

        for entry in &registry.plugins {
            let mut icons = RegistryPluginIcons::default();
            for rel_path in ["logo.png", "logo-light.png", "logo-dark.png"] {
                let Some(digest) = entry.files.get(rel_path) else {
                    continue;
                };
                if is_valid_sha256_hex(&digest.sha256) {
                    active_hashes.insert(digest.sha256.clone());
                }
                if validate_plugin_id(&entry.id).is_err() || !Self::is_valid_icon_digest(digest) {
                    continue;
                }
                if let Some(cached) = self.load_cached_icon_png(digest) {
                    assign_icon_slot(&mut icons, rel_path, Some(png_to_data_url(&cached)));
                } else {
                    pending_downloads.push((entry.id.clone(), rel_path, digest.clone()));
                }
            }
            if !icons.is_empty() {
                icons_by_id.insert(entry.id.clone(), icons);
            }
        }

        if let Some(client) = shared_client {
            if !pending_downloads.is_empty() {
                let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(
                    ICON_HYDRATION_CONCURRENCY,
                ));
                let cache_dir = self.icon_cache_dir();
                let base_url = registry.base_url.clone();
                let allow_loopback = self.allow_loopback_http;
                let mut join_set = tokio::task::JoinSet::new();

                for (plugin_id, rel_path, digest) in pending_downloads {
                    let permit_sem = std::sync::Arc::clone(&semaphore);
                    let client = client.clone();
                    let cache_dir = cache_dir.clone();
                    let base_url = base_url.clone();
                    join_set.spawn(async move {
                        let Ok(_permit) = permit_sem.acquire_owned().await else {
                            return None;
                        };
                        let file_url = format!("{base_url}{plugin_id}/{rel_path}");
                        if !validate_url_scheme(&file_url, allow_loopback) {
                            return None;
                        }
                        let bytes = download_bytes_bounded(&client, &file_url, MAX_ASSET_BYTES)
                            .await
                            .ok()?;
                        if !PluginManager::matches_png_digest(&bytes, &digest) {
                            return None;
                        }
                        let cache_path = cache_dir.join(format!("{}.png", digest.sha256));
                        let _ = write_file_atomic(&cache_path, &bytes);
                        Some((plugin_id, rel_path, png_to_data_url(&bytes)))
                    });
                }

                let _ = tokio::time::timeout(ICON_HYDRATION_BUDGET, async {
                    while let Some(joined) = join_set.join_next().await {
                        if let Ok(Some((plugin_id, rel_path, data_url))) = joined {
                            let icons = icons_by_id.entry(plugin_id).or_default();
                            assign_icon_slot(icons, rel_path, Some(data_url));
                        }
                    }
                })
                .await;
                join_set.abort_all();
            }
        }

        self.prune_unused_icon_cache(&active_hashes);
        icons_by_id
    }

    fn validate_registry(&self, registry: &PluginRegistry) -> Result<(), String> {
        if registry.registry_version != "1.0" {
            return Err(format!(
                "不支持的插件市场版本：{}",
                registry.registry_version
            ));
        }
        validate_base_url(
            &registry.base_url,
            &self.registry_url,
            self.allow_loopback_http,
        )?;
        Ok(())
    }

    fn load_cached_registry(&self) -> Option<(RegistryCacheFile, Option<SystemTime>)> {
        let path = self.registry_cache_path();
        let meta = fs::symlink_metadata(&path).ok()?;
        if is_symlink_or_reparse(&meta) || !meta.is_file() {
            return None;
        }
        let mtime = meta.modified().ok();
        let bytes = read_bounded_regular_file(&path, MAX_REGISTRY_BYTES).ok()?;
        let cache: RegistryCacheFile = serde_json::from_slice(&bytes).ok()?;
        self.validate_registry(&cache.registry).ok()?;
        Some((cache, mtime))
    }

    fn load_state_lenient(&self) -> Result<PluginStateFile, HostError> {
        let path = self.state_file_path();
        let bytes = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(PluginStateFile::default()),
            Err(e) => {
                return Err(HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法读取插件状态文件元数据：{e}"),
                ));
            }
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(HostError::with_params(
                        "host.plugins.symlinkRejected",
                        json!({ "path": path.to_string_lossy() }),
                        "插件状态文件为符号链接，已拒绝访问",
                    ));
                }
                read_bounded_regular_file(&path, MAX_STATE_BYTES)?
            }
        };

        let Ok(Value::Object(root)) = serde_json::from_slice::<Value>(&bytes) else {
            return Ok(PluginStateFile::default());
        };

        let schema_version = root
            .get("schemaVersion")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(1);

        let mut plugins = BTreeMap::new();
        if let Some(Value::Object(entries)) = root.get("plugins") {
            for (key, value) in entries {
                if !value.is_object() {
                    continue;
                }
                if let Ok(record) = serde_json::from_value::<PluginStateRecord>(value.clone()) {
                    plugins.insert(key.clone(), record);
                }
            }
        }

        Ok(PluginStateFile {
            schema_version,
            plugins,
        })
    }

    fn save_state_atomic(&self, state: &PluginStateFile) -> Result<(), HostError> {
        let mut json_bytes = serde_json::to_vec_pretty(state).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("序列化插件状态失败：{e}"),
            )
        })?;
        json_bytes.push(b'\n');
        write_file_atomic(&self.state_file_path(), &json_bytes)
    }

    fn replace_installed_dir_atomic(
        &self,
        plugin_id: &str,
        staging: &mut StagingDir,
    ) -> Result<(), HostError> {
        let installed_root = self.installed_root();
        fs::create_dir_all(&installed_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件安装目录：{e}"),
            )
        })?;
        let installed_meta = fs::symlink_metadata(&installed_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法检查插件安装目录：{e}"),
            )
        })?;
        if is_symlink_or_reparse(&installed_meta) || !installed_meta.is_dir() {
            return Err(HostError::with_params(
                "host.plugins.symlinkRejected",
                json!({ "path": installed_root.to_string_lossy() }),
                "插件安装目录异常（不允许符号链接）",
            ));
        }

        let target_dir = installed_root.join(plugin_id);
        let backup_dir = self
            .plugins_root
            .join(".staging")
            .join(format!("{plugin_id}-backup-{}", unique_suffix()));

        let moved_old = match fs::symlink_metadata(&target_dir) {
            Ok(_) => {
                fs::rename(&target_dir, &backup_dir).map_err(|e| {
                    HostError::with_params(
                        "host.plugins.installFailed",
                        json!({ "detail": e.to_string() }),
                        format!("无法备份旧版本插件目录：{e}"),
                    )
                })?;
                true
            }
            Err(e) if e.kind() == ErrorKind::NotFound => false,
            Err(e) => {
                return Err(HostError::with_params(
                    "host.plugins.installFailed",
                    json!({ "detail": e.to_string() }),
                    format!("无法检查插件目标目录：{e}"),
                ));
            }
        };

        if let Err(e) = fs::rename(staging.path(), &target_dir) {
            if moved_old {
                let _ = fs::rename(&backup_dir, &target_dir);
            }
            return Err(HostError::with_params(
                "host.plugins.installFailed",
                json!({ "detail": e.to_string() }),
                format!("无法原子替换插件目录：{e}"),
            ));
        }

        staging.disarm();
        if moved_old {
            let _ = remove_path_safely(&backup_dir);
        }
        Ok(())
    }

    async fn fetch_registry_core(
        &self,
        force_refresh: bool,
    ) -> Result<(PluginRegistry, bool, Option<String>), HostError> {
        if !force_refresh {
            if let Some((cache, Some(mtime))) = self.load_cached_registry() {
                if let Ok(age) = SystemTime::now().duration_since(mtime) {
                    if age <= REGISTRY_CACHE_TTL {
                        return Ok((cache.registry, true, Some(cache.cached_at)));
                    }
                }
            }
        }

        let fetch_result: Result<PluginRegistry, String> = async {
            let map_registry_err = |e: FetchError| match e {
                FetchError::TooLarge { max_bytes } => {
                    format!("插件市场索引超过大小上限（{max_bytes} 字节）")
                }
                FetchError::Transport(detail) => detail,
            };
            let bytes = if let Some(public_key) = &self.registry_public_key {
                let sig_url = format!("{}.sig", self.registry_url);
                let (reg_res, sig_res) = tokio::join!(
                    self.fetch_bytes_bounded(&self.registry_url, MAX_REGISTRY_BYTES),
                    self.fetch_bytes_bounded(&sig_url, MAX_SIGNATURE_BYTES),
                );
                let bytes = reg_res.map_err(map_registry_err)?;
                let sig_bytes = sig_res.map_err(|e| match e {
                    FetchError::TooLarge { .. } => "插件市场索引签名过大".to_string(),
                    FetchError::Transport(detail) => format!("获取插件市场索引签名失败：{detail}"),
                })?;
                let sig_text = String::from_utf8(sig_bytes)
                    .map_err(|_| "插件市场索引签名格式无效".to_string())?;
                verify_registry_signature(&bytes, &sig_text, public_key)?;
                bytes
            } else {
                self.fetch_bytes_bounded(&self.registry_url, MAX_REGISTRY_BYTES)
                    .await
                    .map_err(map_registry_err)?
            };
            let registry: PluginRegistry = serde_json::from_slice(&bytes)
                .map_err(|e| format!("解析插件市场索引失败：{e}"))?;
            self.validate_registry(&registry)?;
            Ok(registry)
        }
        .await;

        match fetch_result {
            Ok(registry) => {
                let cached_at = now_rfc3339_utc();
                let cache_file = RegistryCacheFile {
                    cached_at: cached_at.clone(),
                    registry: registry.clone(),
                };
                if let Ok(mut serialized) = serde_json::to_vec_pretty(&cache_file) {
                    serialized.push(b'\n');
                    let _ = write_file_atomic(&self.registry_cache_path(), &serialized);
                }
                Ok((registry, false, Some(cached_at)))
            }
            Err(detail) => {
                if let Some((cache, _)) = self.load_cached_registry() {
                    return Ok((cache.registry, true, Some(cache.cached_at)));
                }
                Err(HostError::with_params(
                    "host.plugins.registryFetchFailed",
                    json!({ "detail": detail }),
                    format!("获取插件市场索引失败：{detail}"),
                ))
            }
        }
    }

    pub async fn fetch_registry(
        &self,
        force_refresh: bool,
    ) -> Result<RegistryFetchResponse, HostError> {
        let (registry, from_cache, cached_at) = self.fetch_registry_core(force_refresh).await?;
        let plugin_icons = self.hydrate_registry_icons(&registry, !from_cache).await;
        Ok(RegistryFetchResponse {
            registry,
            from_cache,
            cached_at,
            plugin_icons,
        })
    }

    pub async fn install_from_registry(
        &self,
        plugin_id: &str,
    ) -> Result<PluginInstallResult, HostError> {
        validate_plugin_id(plugin_id)?;

        let (mut registry, from_cache, _) = self.fetch_registry_core(false).await?;
        if !registry.plugins.iter().any(|p| p.id == plugin_id) && from_cache {
            if let Ok((refreshed, _, _)) = self.fetch_registry_core(true).await {
                registry = refreshed;
            }
        }

        let entry = registry
            .plugins
            .iter()
            .find(|p| p.id == plugin_id)
            .cloned()
            .ok_or_else(|| {
                HostError::with_params(
                    "host.plugins.notFoundInRegistry",
                    json!({ "id": plugin_id }),
                    format!("插件市场中未找到插件：{plugin_id}"),
                )
            })?;

        if !entry.files.contains_key("manifest.json") {
            return Err(HostError::with_params(
                "host.plugins.invalidManifest",
                json!({ "id": plugin_id }),
                "插件市场条目缺少 manifest.json",
            ));
        }

        // Pre-validate all listed filenames, declared byte limits, and digest format.
        for (rel_path, digest) in &entry.files {
            let max_bytes = max_bytes_for_file(rel_path).ok_or_else(|| {
                HostError::with_params(
                    "host.plugins.disallowedFile",
                    json!({ "file": rel_path }),
                    format!("插件包含不在白名单中的文件：{rel_path}"),
                )
            })?;
            if digest.bytes > max_bytes as u64 {
                return Err(HostError::with_params(
                    "host.plugins.fileTooLarge",
                    json!({ "file": rel_path, "maxBytes": max_bytes }),
                    format!("插件文件 {rel_path} 超过大小上限（最大 {max_bytes} 字节）"),
                ));
            }
            if digest.bytes == 0 || !is_valid_sha256_hex(&digest.sha256) {
                return Err(HostError::with_params(
                    "host.plugins.checksumMismatch",
                    json!({ "file": rel_path }),
                    format!("插件文件 {rel_path} 摘要声明无效"),
                ));
            }
        }

        let staging = StagingDir::create(&self.plugins_root, plugin_id)?;
        let mut manifest_sha256: Option<String> = None;
        let mut manifest_version: Option<String> = None;

        for (rel_path, digest) in &entry.files {
            let max_bytes = max_bytes_for_file(rel_path).expect("pre-validated file");
            let file_url = format!("{}{}/{}", registry.base_url, plugin_id, rel_path);
            let bytes = self
                .fetch_bytes_bounded(&file_url, max_bytes)
                .await
                .map_err(|e| match e {
                    FetchError::TooLarge { max_bytes } => HostError::with_params(
                        "host.plugins.fileTooLarge",
                        json!({ "file": rel_path, "maxBytes": max_bytes }),
                        format!("下载文件 {rel_path} 超过大小上限（最大 {max_bytes} 字节）"),
                    ),
                    FetchError::Transport(detail) => HostError::with_params(
                        "host.plugins.downloadFailed",
                        json!({ "file": rel_path, "detail": detail }),
                        format!("下载插件文件 {rel_path} 失败：{detail}"),
                    ),
                })?;

            let actual_sha256 = sha256_hex(&bytes);
            if bytes.len() as u64 != digest.bytes || actual_sha256 != digest.sha256 {
                return Err(HostError::with_params(
                    "host.plugins.checksumMismatch",
                    json!({
                        "file": rel_path,
                        "expected": digest.sha256,
                        "actual": actual_sha256
                    }),
                    format!("插件文件 {rel_path} SHA-256 校验失败"),
                ));
            }

            if rel_path.ends_with(".png") && !is_valid_png(&bytes) {
                return Err(HostError::with_params(
                    "host.plugins.invalidPng",
                    json!({ "file": rel_path }),
                    format!("插件图标 {rel_path} 不是有效的 PNG 文件"),
                ));
            }

            if rel_path == "manifest.json" {
                let header: PackManifestHeader =
                    serde_json::from_slice(&bytes).map_err(|e| {
                        HostError::with_params(
                            "host.plugins.invalidManifest",
                            json!({ "detail": e.to_string() }),
                            format!("解析 manifest.json 失败：{e}"),
                        )
                    })?;
                if header.id != plugin_id {
                    return Err(HostError::with_params(
                        "host.plugins.manifestIdMismatch",
                        json!({ "expected": plugin_id, "actual": header.id }),
                        format!(
                            "manifest.json 中的插件 ID（{}）与目标（{plugin_id}）不一致",
                            header.id
                        ),
                    ));
                }
                if header.version.trim().is_empty() {
                    return Err(HostError::with_params(
                        "host.plugins.invalidManifest",
                        json!({ "detail": "missing version" }),
                        "manifest.json 缺少有效的版本号",
                    ));
                }
                manifest_sha256 = Some(actual_sha256);
                manifest_version = Some(header.version);
            } else if rel_path.ends_with(".json") {
                serde_json::from_slice::<Value>(&bytes).map_err(|e| {
                    HostError::with_params(
                        "host.plugins.invalidJson",
                        json!({ "file": rel_path, "detail": e.to_string() }),
                        format!("插件翻译文件 {rel_path} JSON 格式无效：{e}"),
                    )
                })?;
            }

            staging.write_whitelisted(rel_path, &bytes)?;
        }

        let manifest_sha256 = manifest_sha256.ok_or_else(|| {
            HostError::new("host.plugins.invalidManifest", "缺少 manifest.json")
        })?;
        let version = manifest_version.unwrap_or(entry.version);

        let plugins_root = self.plugins_root.clone();
        let plugin_id_owned = plugin_id.to_string();
        let manifest_sha_owned = manifest_sha256.clone();
        tokio::task::spawn_blocking(move || -> Result<(), HostError> {
            let manager = PluginManager::for_local_storage(plugins_root);
            let mut staging = staging;
            let _guard = lock_plugin_mutations();
            let _file_lock = manager.lock_state_file()?;
            let mut state = manager.load_state_lenient()?;
            manager.replace_installed_dir_atomic(&plugin_id_owned, &mut staging)?;

            let enabled = state
                .plugins
                .get(&plugin_id_owned)
                .map(|existing| existing.enabled)
                .unwrap_or(true);
            state.plugins.insert(
                plugin_id_owned,
                PluginStateRecord {
                    enabled,
                    trust_tier: "officialRegistry".to_string(),
                    manifest_sha256: Some(manifest_sha_owned),
                    installed_at: Some(now_rfc3339_utc()),
                },
            );
            manager.save_state_atomic(&state)?;
            Ok(())
        })
        .await
        .map_err(|e| {
            HostError::with_params(
                "host.plugins.installFailed",
                json!({ "detail": e.to_string() }),
                format!("插件安装任务异常中止：{e}"),
            )
        })??;

        Ok(PluginInstallResult {
            id: plugin_id.to_string(),
            version,
            trust_tier: "officialRegistry".to_string(),
            manifest_sha256,
        })
    }

    pub fn import_local(&self, source_path: &Path) -> Result<PluginInstallResult, HostError> {
        if source_path.as_os_str().is_empty() {
            return Err(HostError::new(
                "host.plugins.invalidSourcePath",
                "导入路径不能为空",
            ));
        }

        let src_meta = fs::symlink_metadata(source_path).map_err(|e| {
            if e.kind() == ErrorKind::NotFound {
                HostError::with_params(
                    "host.plugins.sourceNotFound",
                    json!({ "path": source_path.to_string_lossy() }),
                    format!("导入路径不存在：{}", source_path.display()),
                )
            } else {
                HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法访问导入路径：{e}"),
                )
            }
        })?;

        if is_symlink_or_reparse(&src_meta) {
            return Err(HostError::with_params(
                "host.plugins.symlinkRejected",
                json!({ "path": source_path.to_string_lossy() }),
                "不允许导入符号链接路径",
            ));
        }

        let (source_dir_opt, manifest_path) = if src_meta.is_dir() {
            (Some(source_path), source_path.join("manifest.json"))
        } else if src_meta.is_file() {
            if source_path.file_name() != Some(OsStr::new("manifest.json")) {
                return Err(HostError::with_params(
                    "host.plugins.invalidManifest",
                    json!({ "path": source_path.to_string_lossy() }),
                    "单文件导入仅支持 manifest.json",
                ));
            }
            (None, source_path.to_path_buf())
        } else {
            return Err(HostError::with_params(
                "host.plugins.invalidSourcePath",
                json!({ "path": source_path.to_string_lossy() }),
                "导入路径必须是插件目录或 manifest.json 文件",
            ));
        };

        let manifest_bytes = read_bounded_regular_file(&manifest_path, MAX_MANIFEST_BYTES)?;
        let header: PackManifestHeader =
            serde_json::from_slice(&manifest_bytes).map_err(|e| {
                HostError::with_params(
                    "host.plugins.invalidManifest",
                    json!({ "detail": e.to_string() }),
                    format!("解析 manifest.json 失败：{e}"),
                )
            })?;
        validate_plugin_id(&header.id)?;
        if header.version.trim().is_empty() {
            return Err(HostError::with_params(
                "host.plugins.invalidManifest",
                json!({ "detail": "missing version" }),
                "manifest.json 缺少有效的版本号",
            ));
        }

        let manifest_sha256 = sha256_hex(&manifest_bytes);
        let mut staging = StagingDir::create(&self.plugins_root, &header.id)?;
        staging.write_whitelisted("manifest.json", &manifest_bytes)?;

        if let Some(source_dir) = source_dir_opt {
            let i18n_dir = source_dir.join("i18n");
            let i18n_is_dir = match fs::symlink_metadata(&i18n_dir) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) {
                        return Err(HostError::with_params(
                            "host.plugins.symlinkRejected",
                            json!({ "path": i18n_dir.to_string_lossy() }),
                            "不允许导入包含符号链接的 i18n 目录",
                        ));
                    }
                    meta.is_dir()
                }
                Err(e) if e.kind() == ErrorKind::NotFound => false,
                Err(e) => {
                    return Err(HostError::with_params(
                        "host.plugins.ioError",
                        json!({ "detail": e.to_string() }),
                        format!("无法检查 i18n 目录：{e}"),
                    ));
                }
            };

            for &rel_path in ALLOWED_PACK_FILES {
                if rel_path == "manifest.json" {
                    continue;
                }
                if rel_path.starts_with("i18n/") && !i18n_is_dir {
                    continue;
                }
                let mut candidate = source_dir.to_path_buf();
                for segment in rel_path.split('/') {
                    candidate.push(segment);
                }

                match fs::symlink_metadata(&candidate) {
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    Err(e) => {
                        return Err(HostError::with_params(
                            "host.plugins.ioError",
                            json!({ "detail": e.to_string() }),
                            format!("无法读取插件资源 {rel_path}：{e}"),
                        ));
                    }
                    Ok(meta) => {
                        if is_symlink_or_reparse(&meta) {
                            return Err(HostError::with_params(
                                "host.plugins.symlinkRejected",
                                json!({ "path": candidate.to_string_lossy() }),
                                format!("不允许导入符号链接文件：{rel_path}"),
                            ));
                        }
                        if !meta.is_file() {
                            return Err(HostError::with_params(
                                "host.plugins.invalidSourcePath",
                                json!({ "path": candidate.to_string_lossy() }),
                                format!("插件资源不是常规文件：{rel_path}"),
                            ));
                        }
                    }
                }

                let bytes = read_bounded_regular_file(&candidate, MAX_ASSET_BYTES)?;
                if rel_path.ends_with(".png") && !is_valid_png(&bytes) {
                    return Err(HostError::with_params(
                        "host.plugins.invalidPng",
                        json!({ "file": rel_path }),
                        format!("插件图标 {rel_path} 不是有效的 PNG 文件"),
                    ));
                }
                if rel_path.ends_with(".json") {
                    serde_json::from_slice::<Value>(&bytes).map_err(|e| {
                        HostError::with_params(
                            "host.plugins.invalidJson",
                            json!({ "file": rel_path, "detail": e.to_string() }),
                            format!("插件翻译文件 {rel_path} JSON 格式无效：{e}"),
                        )
                    })?;
                }
                staging.write_whitelisted(rel_path, &bytes)?;
            }
        }

        {
            let _guard = lock_plugin_mutations();
            let _file_lock = self.lock_state_file()?;
            let mut state = self.load_state_lenient()?;
            self.replace_installed_dir_atomic(&header.id, &mut staging)?;

            state.plugins.insert(
                header.id.clone(),
                PluginStateRecord {
                    enabled: true,
                    trust_tier: "localUnverified".to_string(),
                    manifest_sha256: Some(manifest_sha256.clone()),
                    installed_at: Some(now_rfc3339_utc()),
                },
            );
            self.save_state_atomic(&state)?;
        }

        Ok(PluginInstallResult {
            id: header.id,
            version: header.version,
            trust_tier: "localUnverified".to_string(),
            manifest_sha256,
        })
    }

    pub fn remove(&self, plugin_id: &str) -> Result<(), HostError> {
        validate_plugin_id(plugin_id)?;

        let _guard = lock_plugin_mutations();
        let _file_lock = self.lock_state_file()?;
        let mut state = self.load_state_lenient()?;
        let target_dir = self.installed_root().join(plugin_id);
        remove_path_safely(&target_dir)?;

        if state.plugins.remove(plugin_id).is_some() {
            self.save_state_atomic(&state)?;
        }
        Ok(())
    }
}

fn remove_path_safely(path: &Path) -> Result<(), HostError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(HostError::with_params(
                "host.plugins.removeFailed",
                json!({ "detail": e.to_string() }),
                format!("无法检查待删除插件目录：{e}"),
            ));
        }
    };

    let result = if is_symlink_or_reparse(&meta) {
        fs::remove_file(path).or_else(|_| fs::remove_dir(path))
    } else if meta.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };

    result.map_err(|e| {
        HostError::with_params(
            "host.plugins.removeFailed",
            json!({ "detail": e.to_string() }),
            format!("删除插件目录失败：{e}"),
        )
    })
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    static NEXT_TMP_ID: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let id = NEXT_TMP_ID.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "aicleaner-plugins-test-{prefix}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn valid_png_bytes() -> Vec<u8> {
        vec![
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52,
        ]
    }

    fn sample_manifest_bytes(id: &str, version: &str) -> Vec<u8> {
        serde_json::to_vec_pretty(&json!({
            "schemaVersion": "1.0",
            "id": id,
            "kind": "client",
            "version": version,
            "minCoreVersion": "2.0.0",
            "name": "Acme AI",
            "description": "Acme AI cleanup rules",
            "protectedSummary": "Protects auth tokens",
            "platforms": {
                "macos": { "rules": [] }
            }
        }))
        .expect("serialize sample manifest")
    }

    fn sample_registry_bytes(
        base_url: &str,
        id: &str,
        version: &str,
        files: BTreeMap<String, FileDigest>,
    ) -> Vec<u8> {
        serde_json::to_vec_pretty(&json!({
            "registryVersion": "1.0",
            "generatedAt": "2026-12-01T00:00:00Z",
            "baseUrl": base_url,
            "plugins": [
                {
                    "id": id,
                    "kind": "client",
                    "version": version,
                    "minCoreVersion": "2.0.0",
                    "name": "Acme AI",
                    "description": "Acme AI cleanup rules",
                    "descriptionEn": "Acme AI cleanup rules",
                    "platforms": ["macos", "windows", "linux"],
                    "hasUninstall": false,
                    "files": files
                }
            ]
        }))
        .expect("serialize sample registry")
    }

    async fn spawn_http_mock_with_builder<F>(
        build_routes: F,
    ) -> Option<(String, tokio::task::JoinHandle<()>)>
    where
        F: FnOnce(&str) -> HashMap<String, Vec<u8>>,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.ok()?;
        let addr = listener.local_addr().ok()?;
        // Probe whether loopback TCP connect is permitted in the current sandbox.
        match tokio::net::TcpStream::connect(addr).await {
            Ok(probe_client) => {
                drop(probe_client);
                let _ = listener.accept().await;
            }
            Err(e) if e.kind() == ErrorKind::PermissionDenied => return None,
            Err(_) => return None,
        }
        let base_url = format!("http://{addr}/");
        let routes = Arc::new(build_routes(&base_url));
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/");
                    if let Some(body) = routes.get(path) {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = socket.write_all(header.as_bytes()).await;
                        let _ = socket.write_all(body).await;
                    } else {
                        let _ = socket
                            .write_all(
                                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                    }
                    let _ = socket.shutdown().await;
                });
            }
        });
        Some((base_url, handle))
    }

    #[test]
    fn sha256_matches_nist_fips_180_4_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(
            sha256_hex(
                b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
            ),
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
        );
        assert_eq!(
            sha256_hex(&vec![b'a'; 1_000_000]),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn validates_plugin_ids_and_rejects_traversal_and_windows_reserved_names() {
        for valid in [
            "ab",
            "acme-ai",
            "0-client",
            "a12345678901234567890123456789012345678",
        ] {
            assert!(validate_plugin_id(valid).is_ok(), "should accept {valid}");
        }
        for invalid in [
            "",
            "a",
            "-leading",
            "UpperCase",
            "../escape",
            "a/b",
            "a\\b",
            "has_underscore",
            "has.dot",
            "con",
            "prn",
            "aux",
            "nul",
            "com1",
            "com9",
            "lpt1",
            "lpt9",
            "a123456789012345678901234567890123456789", // 40 chars
        ] {
            let err = validate_plugin_id(invalid).expect_err(&format!("should reject {invalid}"));
            assert_eq!(err.code, "host.plugins.invalidId");
        }
    }

    #[test]
    fn formats_rfc3339_utc_timestamps_accurately() {
        assert_eq!(format_unix_secs_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_unix_secs_rfc3339(1_709_164_800), "2024-02-29T00:00:00Z");
        assert_eq!(format_unix_secs_rfc3339(1_796_083_200), "2026-12-01T00:00:00Z");
    }

    #[test]
    fn resolves_plugins_root_for_sandbox_and_host() {
        let sandbox = plugins_root_from_env(|key| match key {
            "AI_CLEANER_HOME" => Some("/tmp/sandbox-home".to_string()),
            "HOME" => Some("/Users/real".to_string()),
            _ => None,
        })
        .expect("sandbox root");
        assert_eq!(
            sandbox,
            PathBuf::from("/tmp/sandbox-home")
                .join(".aicleaner-data")
                .join("plugins")
        );

        #[cfg(target_os = "macos")]
        {
            let host = plugins_root_from_env(|key| match key {
                "HOME" => Some("/Users/alice".to_string()),
                _ => None,
            })
            .expect("macos host root");
            assert_eq!(
                host,
                PathBuf::from("/Users/alice/Library/Application Support/AICleaner/plugins")
            );
        }
    }

    #[tokio::test]
    async fn fetch_registry_happy_path_and_offline_cache_fallback() {
        let tmp = TempDir::new("registry");
        let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
        let mut files = BTreeMap::new();
        files.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&manifest),
                bytes: manifest.len() as u64,
            },
        );

        let online = Arc::new(AtomicBool::new(true));
        let base_url = "https://example.invalid/plugins/".to_string();
        let registry_url = format!("{base_url}registry.json");
        let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files.clone());

        let online_flag = Arc::clone(&online);
        let reg_url_clone = registry_url.clone();
        let reg_bytes_clone = registry_bytes.clone();
        let manager = PluginManager::with_mock_transport(
            tmp.path().to_path_buf(),
            registry_url.clone(),
            Arc::new(move |url| {
                if !online_flag.load(Ordering::SeqCst) {
                    return Err("network offline".to_string());
                }
                if url == reg_url_clone {
                    Ok(reg_bytes_clone.clone())
                } else {
                    Err(format!("unexpected url: {url}"))
                }
            }),
        );

        let first = manager.fetch_registry(true).await.expect("online fetch");
        assert!(!first.from_cache);
        assert_eq!(first.registry.plugins.len(), 1);
        assert!(tmp.path().join("registry-cache.json").is_file());

        // Go offline and verify fallback returns cached registry.
        online.store(false, Ordering::SeqCst);
        let fallback = manager
            .fetch_registry(true)
            .await
            .expect("offline cache fallback");
        assert!(fallback.from_cache);
        assert!(fallback.cached_at.is_some());
        assert_eq!(fallback.registry.plugins[0].id, "acme-ai");

        // Offline with no cache returns structured registryFetchFailed error.
        let empty_tmp = TempDir::new("registry-no-cache");
        let offline_mgr = PluginManager::with_mock_transport(
            empty_tmp.path().to_path_buf(),
            registry_url,
            Arc::new(|_| Err("connection refused".to_string())),
        );
        let err = offline_mgr
            .fetch_registry(true)
            .await
            .expect_err("must fail without cache");
        assert_eq!(err.code, "host.plugins.registryFetchFailed");
    }

    #[test]
    fn reqwest_client_builds_cleanly_with_rustls_ring_provider() {
        let tmp = TempDir::new("tls-client");
        let manager = PluginManager::with_http_registry(
            tmp.path().to_path_buf(),
            OFFICIAL_REGISTRY_URL.to_string(),
        );
        assert!(manager.build_http_client().is_ok());
    }

    #[tokio::test]
    async fn fetch_and_install_via_loopback_tcp_http_server_when_permitted() {
        let manifest = sample_manifest_bytes("loopback-ai", "1.1.0");
        let logo = valid_png_bytes();
        let mut files = BTreeMap::new();
        files.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&manifest),
                bytes: manifest.len() as u64,
            },
        );
        files.insert(
            "logo.png".to_string(),
            FileDigest {
                sha256: sha256_hex(&logo),
                bytes: logo.len() as u64,
            },
        );

        let manifest_clone = manifest.clone();
        let logo_clone = logo.clone();
        let files_clone = files.clone();
        let Some((base_url, handle)) = spawn_http_mock_with_builder(move |base| {
            let mut routes = HashMap::new();
            routes.insert(
                "/registry.json".to_string(),
                sample_registry_bytes(base, "loopback-ai", "1.1.0", files_clone),
            );
            routes.insert("/loopback-ai/manifest.json".to_string(), manifest_clone);
            routes.insert("/loopback-ai/logo.png".to_string(), logo_clone);
            routes
        })
        .await
        else {
            // Sandbox disallows local TCP bind; mock-transport tests still provide full coverage.
            return;
        };

        let tmp = TempDir::new("loopback-http");
        let manager = PluginManager::with_http_registry(
            tmp.path().to_path_buf(),
            format!("{base_url}registry.json"),
        );

        let fetched = manager
            .fetch_registry(true)
            .await
            .expect("real HTTP fetch_registry");
        assert!(!fetched.from_cache);
        assert_eq!(fetched.registry.plugins[0].id, "loopback-ai");
        let expected_logo_url = png_to_data_url(&logo);
        assert_eq!(
            fetched
                .plugin_icons
                .get("loopback-ai")
                .and_then(|icons| icons.logo_data_url.as_deref()),
            Some(expected_logo_url.as_str())
        );

        let installed = manager
            .install_from_registry("loopback-ai")
            .await
            .expect("real HTTP install_from_registry");
        assert_eq!(installed.id, "loopback-ai");
        assert_eq!(installed.trust_tier, "officialRegistry");
        assert_eq!(installed.manifest_sha256, sha256_hex(&manifest));

        // Stop server and verify offline cache fallback over real Reqwest transport.
        handle.abort();
        let _ = handle.await;
        let cached = manager
            .fetch_registry(true)
            .await
            .expect("offline fallback after server shutdown");
        assert!(cached.from_cache);
        assert!(cached.cached_at.is_some());
        assert_eq!(
            cached
                .plugin_icons
                .get("loopback-ai")
                .and_then(|icons| icons.logo_data_url.as_deref()),
            Some(expected_logo_url.as_str())
        );
    }

    #[tokio::test]
    async fn rejects_non_https_registry_and_base_url_in_production_mode() {
        let tmp = TempDir::new("https-only");
        let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
        let mut files = BTreeMap::new();
        files.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&manifest),
                bytes: manifest.len() as u64,
            },
        );
        let bad_registry =
            sample_registry_bytes("http://insecure.example/plugins/", "acme-ai", "1.0.0", files);
        let manager = PluginManager::with_mock_transport(
            tmp.path().to_path_buf(),
            "https://example.invalid/registry.json".to_string(),
            Arc::new(move |_| Ok(bad_registry.clone())),
        );
        let err = manager
            .fetch_registry(true)
            .await
            .expect_err("must reject http:// baseUrl");
        assert_eq!(err.code, "host.plugins.registryFetchFailed");
    }

    #[tokio::test]
    async fn install_from_registry_happy_path_writes_files_and_preserves_enabled_state() {
        let tmp = TempDir::new("install-ok");
        let manifest = sample_manifest_bytes("acme-ai", "1.2.3");
        let logo = valid_png_bytes();
        let i18n_en = br#"{"name":"Acme AI"}"#.to_vec();

        let mut files = BTreeMap::new();
        files.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&manifest),
                bytes: manifest.len() as u64,
            },
        );
        files.insert(
            "logo.png".to_string(),
            FileDigest {
                sha256: sha256_hex(&logo),
                bytes: logo.len() as u64,
            },
        );
        files.insert(
            "i18n/en.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&i18n_en),
                bytes: i18n_en.len() as u64,
            },
        );

        let base_url = "https://example.invalid/plugins/".to_string();
        let registry_url = format!("{base_url}registry.json");
        let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.2.3", files);

        let mut responses = HashMap::new();
        responses.insert(registry_url.clone(), registry_bytes);
        responses.insert(format!("{base_url}acme-ai/manifest.json"), manifest.clone());
        responses.insert(format!("{base_url}acme-ai/logo.png"), logo.clone());
        responses.insert(format!("{base_url}acme-ai/i18n/en.json"), i18n_en.clone());

        let manager = PluginManager::with_mock_transport(
            tmp.path().to_path_buf(),
            registry_url,
            Arc::new(move |url| {
                responses
                    .get(url)
                    .cloned()
                    .ok_or_else(|| format!("404: {url}"))
            }),
        );

        let installed = manager
            .install_from_registry("acme-ai")
            .await
            .expect("install acme-ai");
        assert_eq!(installed.id, "acme-ai");
        assert_eq!(installed.version, "1.2.3");
        assert_eq!(installed.trust_tier, "officialRegistry");
        assert_eq!(installed.manifest_sha256, sha256_hex(&manifest));

        let pack_dir = tmp.path().join("installed").join("acme-ai");
        assert_eq!(fs::read(pack_dir.join("manifest.json")).unwrap(), manifest);
        assert_eq!(fs::read(pack_dir.join("logo.png")).unwrap(), logo);
        assert_eq!(fs::read(pack_dir.join("i18n/en.json")).unwrap(), i18n_en);

        let state_raw = fs::read_to_string(tmp.path().join("plugins-state.json")).unwrap();
        let state_json: Value = serde_json::from_str(&state_raw).unwrap();
        assert_eq!(state_json["schemaVersion"], 1);
        assert_eq!(state_json["plugins"]["acme-ai"]["enabled"], true);
        assert_eq!(
            state_json["plugins"]["acme-ai"]["trustTier"],
            "officialRegistry"
        );
        assert_eq!(
            state_json["plugins"]["acme-ai"]["manifestSha256"],
            installed.manifest_sha256
        );
        assert!(state_json["plugins"]["acme-ai"]["installedAt"].is_string());

        let installed_json = serde_json::to_value(&installed).unwrap();
        assert_eq!(installed_json["trustTier"], "officialRegistry");
        assert_eq!(installed_json["manifestSha256"], installed.manifest_sha256);

        let mut state: PluginStateFile = serde_json::from_str(&state_raw).unwrap();
        assert_eq!(state.schema_version, 1);
        let record = state.plugins.get_mut("acme-ai").expect("state record");
        assert!(record.enabled);
        assert_eq!(record.trust_tier, "officialRegistry");
        assert_eq!(
            record.manifest_sha256.as_deref(),
            Some(installed.manifest_sha256.as_str())
        );
        assert!(record.installed_at.is_some());

        // Missing plugin returns host.plugins.notFoundInRegistry.
        let missing_err = manager
            .install_from_registry("nonexistent-pack")
            .await
            .expect_err("must report notFoundInRegistry");
        assert_eq!(missing_err.code, "host.plugins.notFoundInRegistry");

        // Disable plugin and re-install from registry: enabled: false must be preserved.
        record.enabled = false;
        fs::write(
            tmp.path().join("plugins-state.json"),
            serde_json::to_vec_pretty(&state).unwrap(),
        )
        .unwrap();
        manager
            .install_from_registry("acme-ai")
            .await
            .expect("re-install acme-ai");
        let updated: PluginStateFile = serde_json::from_str(
            &fs::read_to_string(tmp.path().join("plugins-state.json")).unwrap(),
        )
        .unwrap();
        assert!(!updated.plugins["acme-ai"].enabled);
    }

    #[tokio::test]
    async fn install_from_registry_rolls_back_on_sha256_mismatch() {
        let tmp = TempDir::new("install-sha-mismatch");
        let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
        let mut files = BTreeMap::new();
        files.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: "0".repeat(64),
                bytes: manifest.len() as u64,
            },
        );
        let base_url = "https://example.invalid/plugins/".to_string();
        let registry_url = format!("{base_url}registry.json");
        let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files);

        let mut responses = HashMap::new();
        responses.insert(registry_url.clone(), registry_bytes);
        responses.insert(format!("{base_url}acme-ai/manifest.json"), manifest);

        let manager = PluginManager::with_mock_transport(
            tmp.path().to_path_buf(),
            registry_url,
            Arc::new(move |url| {
                responses
                    .get(url)
                    .cloned()
                    .ok_or_else(|| format!("404: {url}"))
            }),
        );

        let err = manager
            .install_from_registry("acme-ai")
            .await
            .expect_err("must fail on sha256 mismatch");
        assert_eq!(err.code, "host.plugins.checksumMismatch");
        assert!(!tmp.path().join("installed").join("acme-ai").exists());
        // Staging directory must be cleaned up on error.
        let staging_entries = fs::read_dir(tmp.path().join(".staging"))
            .map(|iter| iter.count())
            .unwrap_or(0);
        assert_eq!(staging_entries, 0);
    }

    #[tokio::test]
    async fn install_from_registry_rejects_disallowed_filename_and_manifest_id_mismatch() {
        let tmp = TempDir::new("install-disallowed");
        let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
        let evil = b"owned".to_vec();
        let mut files = BTreeMap::new();
        files.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&manifest),
                bytes: manifest.len() as u64,
            },
        );
        files.insert(
            "../evil.txt".to_string(),
            FileDigest {
                sha256: sha256_hex(&evil),
                bytes: evil.len() as u64,
            },
        );
        let base_url = "https://example.invalid/plugins/".to_string();
        let registry_url = format!("{base_url}registry.json");
        let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files);

        let mut responses = HashMap::new();
        responses.insert(registry_url.clone(), registry_bytes);

        let manager = PluginManager::with_mock_transport(
            tmp.path().to_path_buf(),
            registry_url.clone(),
            Arc::new(move |url| {
                responses
                    .get(url)
                    .cloned()
                    .ok_or_else(|| format!("404: {url}"))
            }),
        );

        let err = manager
            .install_from_registry("acme-ai")
            .await
            .expect_err("must reject ../evil.txt");
        assert_eq!(err.code, "host.plugins.disallowedFile");
        assert!(!tmp.path().join("installed").join("acme-ai").exists());

        // Also verify manifest.id mismatch is rejected.
        let tmp2 = TempDir::new("install-id-mismatch");
        let wrong_manifest = sample_manifest_bytes("other-id", "1.0.0");
        let mut files2 = BTreeMap::new();
        files2.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&wrong_manifest),
                bytes: wrong_manifest.len() as u64,
            },
        );
        let reg2 = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files2);
        let mut resp2 = HashMap::new();
        resp2.insert(registry_url.clone(), reg2);
        resp2.insert(format!("{base_url}acme-ai/manifest.json"), wrong_manifest);
        let mgr2 = PluginManager::with_mock_transport(
            tmp2.path().to_path_buf(),
            registry_url,
            Arc::new(move |url| resp2.get(url).cloned().ok_or_else(|| format!("404: {url}"))),
        );
        let err2 = mgr2
            .install_from_registry("acme-ai")
            .await
            .expect_err("must reject manifest id mismatch");
        assert_eq!(err2.code, "host.plugins.manifestIdMismatch");
        assert!(!tmp2.path().join("installed").join("acme-ai").exists());
    }

    #[test]
    fn import_local_supports_directory_and_single_manifest_and_rejects_bad_png_and_symlinks() {
        let tmp = TempDir::new("import-local");
        let manager = PluginManager::with_mock_transport(
            tmp.path().join("plugins"),
            OFFICIAL_REGISTRY_URL.to_string(),
            Arc::new(|_| Err("offline".to_string())),
        );

        // 1. Directory import copies only whitelisted files.
        let src_dir = tmp.path().join("src-dir");
        fs::create_dir_all(src_dir.join("i18n")).unwrap();
        let manifest = sample_manifest_bytes("local-pack", "0.1.0");
        let logo = valid_png_bytes();
        fs::write(src_dir.join("manifest.json"), &manifest).unwrap();
        fs::write(src_dir.join("logo.png"), &logo).unwrap();
        fs::write(src_dir.join("i18n/en.json"), br#"{"name":"Local"}"#).unwrap();
        fs::write(src_dir.join("ignored.txt"), b"do not copy").unwrap();

        let res = manager.import_local(&src_dir).expect("import directory");
        assert_eq!(res.id, "local-pack");
        assert_eq!(res.trust_tier, "localUnverified");
        let installed_dir = tmp.path().join("plugins/installed/local-pack");
        assert!(installed_dir.join("manifest.json").is_file());
        assert!(installed_dir.join("logo.png").is_file());
        assert!(installed_dir.join("i18n/en.json").is_file());
        assert!(!installed_dir.join("ignored.txt").exists());

        // 2. Single manifest.json import.
        let single_dir = tmp.path().join("single-src");
        fs::create_dir_all(&single_dir).unwrap();
        let single_manifest_path = single_dir.join("manifest.json");
        let single_manifest = sample_manifest_bytes("single-pack", "0.2.0");
        fs::write(&single_manifest_path, &single_manifest).unwrap();
        let single_res = manager
            .import_local(&single_manifest_path)
            .expect("import single manifest.json");
        assert_eq!(single_res.id, "single-pack");
        assert_eq!(single_res.version, "0.2.0");
        assert_eq!(single_res.trust_tier, "localUnverified");

        // 3. Invalid PNG magic rejection.
        let bad_png_dir = tmp.path().join("bad-png");
        fs::create_dir_all(&bad_png_dir).unwrap();
        fs::write(
            bad_png_dir.join("manifest.json"),
            sample_manifest_bytes("bad-png-pack", "0.1.0"),
        )
        .unwrap();
        fs::write(bad_png_dir.join("logo.png"), b"not a real png").unwrap();
        let err = manager
            .import_local(&bad_png_dir)
            .expect_err("must reject invalid PNG");
        assert_eq!(err.code, "host.plugins.invalidPng");
        assert!(!tmp.path().join("plugins/installed/bad-png-pack").exists());

        // 4. Oversized asset rejection.
        let big_png_dir = tmp.path().join("big-png");
        fs::create_dir_all(&big_png_dir).unwrap();
        fs::write(
            big_png_dir.join("manifest.json"),
            sample_manifest_bytes("big-png-pack", "0.1.0"),
        )
        .unwrap();
        let mut oversized = valid_png_bytes();
        oversized.resize(MAX_ASSET_BYTES + 1, 0);
        fs::write(big_png_dir.join("logo.png"), &oversized).unwrap();
        let err = manager
            .import_local(&big_png_dir)
            .expect_err("must reject oversized logo.png");
        assert_eq!(err.code, "host.plugins.fileTooLarge");

        // 5. Unix symlink rejection (root dir, asset file, and i18n directory).
        #[cfg(unix)]
        {
            let link_path = tmp.path().join("symlink-src");
            std::os::unix::fs::symlink(&src_dir, &link_path).unwrap();
            let err = manager
                .import_local(&link_path)
                .expect_err("must reject symlink root");
            assert_eq!(err.code, "host.plugins.symlinkRejected");

            let sym_i18n_dir = tmp.path().join("sym-i18n");
            fs::create_dir_all(&sym_i18n_dir).unwrap();
            fs::write(
                sym_i18n_dir.join("manifest.json"),
                sample_manifest_bytes("sym-i18n-pack", "0.1.0"),
            )
            .unwrap();
            std::os::unix::fs::symlink(src_dir.join("i18n"), sym_i18n_dir.join("i18n")).unwrap();
            let err = manager
                .import_local(&sym_i18n_dir)
                .expect_err("must reject symlink i18n dir");
            assert_eq!(err.code, "host.plugins.symlinkRejected");
            assert!(!tmp.path().join("plugins/installed/sym-i18n-pack").exists());

            let sym_logo_dir = tmp.path().join("sym-logo");
            fs::create_dir_all(&sym_logo_dir).unwrap();
            fs::write(
                sym_logo_dir.join("manifest.json"),
                sample_manifest_bytes("sym-logo-pack", "0.1.0"),
            )
            .unwrap();
            std::os::unix::fs::symlink(src_dir.join("logo.png"), sym_logo_dir.join("logo.png"))
                .unwrap();
            let err = manager
                .import_local(&sym_logo_dir)
                .expect_err("must reject symlink logo.png");
            assert_eq!(err.code, "host.plugins.symlinkRejected");
            assert!(!tmp.path().join("plugins/installed/sym-logo-pack").exists());
        }
    }

    #[test]
    fn remove_deletes_installed_dir_and_state_entry_and_rejects_traversal() {
        let tmp = TempDir::new("remove");
        let plugins_root = tmp.path().join("plugins");
        let manager = PluginManager::with_mock_transport(
            plugins_root.clone(),
            OFFICIAL_REGISTRY_URL.to_string(),
            Arc::new(|_| Err("offline".to_string())),
        );

        let src_dir = tmp.path().join("src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(
            src_dir.join("manifest.json"),
            sample_manifest_bytes("removable-pack", "1.0.0"),
        )
        .unwrap();
        manager.import_local(&src_dir).expect("import");

        let err = manager
            .remove("../outside")
            .expect_err("must reject traversal");
        assert_eq!(err.code, "host.plugins.invalidId");

        manager.remove("removable-pack").expect("remove pack");
        assert!(!plugins_root.join("installed/removable-pack").exists());
        let state: PluginStateFile = serde_json::from_str(
            &fs::read_to_string(plugins_root.join("plugins-state.json")).unwrap(),
        )
        .unwrap();
        assert!(!state.plugins.contains_key("removable-pack"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_installs_preserve_both_entries_in_state() {
        let tmp = TempDir::new("concurrent-installs");
        let alpha_manifest = sample_manifest_bytes("alpha-ai", "1.0.0");
        let beta_manifest = sample_manifest_bytes("beta-ai", "2.0.0");
        let alpha_sha = sha256_hex(&alpha_manifest);
        let beta_sha = sha256_hex(&beta_manifest);

        let base_url = "https://example.invalid/plugins/".to_string();
        let registry_url = format!("{base_url}registry.json");
        let registry_bytes = serde_json::to_vec_pretty(&json!({
            "registryVersion": "1.0",
            "generatedAt": "2026-12-01T00:00:00Z",
            "baseUrl": base_url,
            "plugins": [
                {
                    "id": "alpha-ai",
                    "kind": "client",
                    "version": "1.0.0",
                    "minCoreVersion": "2.0.0",
                    "name": "Alpha AI",
                    "description": "Alpha rules",
                    "platforms": ["macos", "windows", "linux"],
                    "hasUninstall": false,
                    "files": {
                        "manifest.json": {
                            "sha256": alpha_sha,
                            "bytes": alpha_manifest.len()
                        }
                    }
                },
                {
                    "id": "beta-ai",
                    "kind": "client",
                    "version": "2.0.0",
                    "minCoreVersion": "2.0.0",
                    "name": "Beta AI",
                    "description": "Beta rules",
                    "platforms": ["macos", "windows", "linux"],
                    "hasUninstall": false,
                    "files": {
                        "manifest.json": {
                            "sha256": beta_sha,
                            "bytes": beta_manifest.len()
                        }
                    }
                }
            ]
        }))
        .unwrap();

        let mut responses = HashMap::new();
        responses.insert(registry_url.clone(), registry_bytes);
        responses.insert(
            format!("{base_url}alpha-ai/manifest.json"),
            alpha_manifest.clone(),
        );
        responses.insert(
            format!("{base_url}beta-ai/manifest.json"),
            beta_manifest.clone(),
        );
        let responses = Arc::new(responses);

        let make_manager = |resp: Arc<HashMap<String, Vec<u8>>>| {
            PluginManager::with_mock_transport(
                tmp.path().to_path_buf(),
                registry_url.clone(),
                Arc::new(move |url| resp.get(url).cloned().ok_or_else(|| format!("404: {url}"))),
            )
        };

        let m1 = Arc::new(make_manager(Arc::clone(&responses)));
        let m2 = Arc::new(make_manager(responses));

        let (r1, r2) = tokio::join!(
            tokio::spawn(async move { m1.install_from_registry("alpha-ai").await }),
            tokio::spawn(async move { m2.install_from_registry("beta-ai").await }),
        );
        let res_alpha = r1.expect("alpha task").expect("install alpha-ai");
        let res_beta = r2.expect("beta task").expect("install beta-ai");
        assert_eq!(res_alpha.manifest_sha256, alpha_sha);
        assert_eq!(res_beta.manifest_sha256, beta_sha);

        assert!(tmp.path().join("installed/alpha-ai/manifest.json").is_file());
        assert!(tmp.path().join("installed/beta-ai/manifest.json").is_file());

        let state: PluginStateFile = serde_json::from_str(
            &fs::read_to_string(tmp.path().join("plugins-state.json")).unwrap(),
        )
        .unwrap();
        let alpha_rec = state.plugins.get("alpha-ai").expect("alpha-ai in state");
        let beta_rec = state.plugins.get("beta-ai").expect("beta-ai in state");
        assert_eq!(alpha_rec.trust_tier, "officialRegistry");
        assert_eq!(alpha_rec.manifest_sha256.as_deref(), Some(alpha_sha.as_str()));
        assert_eq!(beta_rec.trust_tier, "officialRegistry");
        assert_eq!(beta_rec.manifest_sha256.as_deref(), Some(beta_sha.as_str()));
    }

    #[test]
    fn malformed_state_entry_is_skipped_without_wiping_valid_siblings() {
        let tmp = TempDir::new("malformed-state-entry");
        let plugins_root = tmp.path().join("plugins");
        fs::create_dir_all(&plugins_root).unwrap();

        let keep_sha = sha256_hex(b"keep-manifest");
        let seeded_state = json!({
            "schemaVersion": 1,
            "plugins": {
                "keep-ai": {
                    "enabled": false,
                    "trustTier": "officialRegistry",
                    "manifestSha256": keep_sha,
                    "installedAt": "2026-12-01T00:00:00Z"
                },
                "broken-str": "not-an-object",
                "broken-type": {
                    "enabled": "not-a-bool",
                    "trustTier": "officialRegistry"
                }
            }
        });
        fs::write(
            plugins_root.join("plugins-state.json"),
            serde_json::to_vec_pretty(&seeded_state).unwrap(),
        )
        .unwrap();

        let manager = PluginManager::with_mock_transport(
            plugins_root.clone(),
            OFFICIAL_REGISTRY_URL.to_string(),
            Arc::new(|_| Err("offline".to_string())),
        );

        let src_dir = tmp.path().join("new-pack-src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(
            src_dir.join("manifest.json"),
            sample_manifest_bytes("new-pack", "1.0.0"),
        )
        .unwrap();
        manager.import_local(&src_dir).expect("import new-pack");

        let state: PluginStateFile = serde_json::from_str(
            &fs::read_to_string(plugins_root.join("plugins-state.json")).unwrap(),
        )
        .unwrap();
        let kept = state.plugins.get("keep-ai").expect("keep-ai must survive");
        assert!(!kept.enabled);
        assert_eq!(kept.trust_tier, "officialRegistry");
        assert_eq!(kept.manifest_sha256.as_deref(), Some(keep_sha.as_str()));
        assert!(state.plugins.contains_key("new-pack"));
        assert!(!state.plugins.contains_key("broken-str"));
        assert!(!state.plugins.contains_key("broken-type"));

        manager.remove("new-pack").expect("remove new-pack");
        let after_remove: PluginStateFile = serde_json::from_str(
            &fs::read_to_string(plugins_root.join("plugins-state.json")).unwrap(),
        )
        .unwrap();
        assert!(after_remove.plugins.contains_key("keep-ai"));
        assert!(!after_remove.plugins.contains_key("new-pack"));
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_state_file_returns_error_without_clobbering_target() {
        let tmp = TempDir::new("symlink-state");
        let plugins_root = tmp.path().join("plugins");
        fs::create_dir_all(&plugins_root).unwrap();

        let outside_target = tmp.path().join("outside-secret.json");
        fs::write(&outside_target, b"do-not-overwrite").unwrap();
        std::os::unix::fs::symlink(&outside_target, plugins_root.join("plugins-state.json"))
            .unwrap();

        let manager = PluginManager::with_mock_transport(
            plugins_root.clone(),
            OFFICIAL_REGISTRY_URL.to_string(),
            Arc::new(|_| Err("offline".to_string())),
        );

        let src_dir = tmp.path().join("src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(
            src_dir.join("manifest.json"),
            sample_manifest_bytes("blocked-pack", "1.0.0"),
        )
        .unwrap();

        let import_err = manager
            .import_local(&src_dir)
            .expect_err("import must reject symlinked plugins-state.json");
        assert_eq!(import_err.code, "host.plugins.symlinkRejected");
        assert!(!plugins_root.join("installed/blocked-pack").exists());
        assert_eq!(fs::read(&outside_target).unwrap(), b"do-not-overwrite");

        let remove_err = manager
            .remove("blocked-pack")
            .expect_err("remove must reject symlinked plugins-state.json");
        assert_eq!(remove_err.code, "host.plugins.symlinkRejected");
        assert_eq!(fs::read(&outside_target).unwrap(), b"do-not-overwrite");
    }

    #[test]
    fn verifies_registry_signature_and_rejects_tampering() {
        // RFC 8032 test vector 1 (empty message).
        let key = decode_hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
            .unwrap()
            .try_into()
            .unwrap();
        let sig = "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";
        assert!(verify_registry_signature(b"", sig, &key).is_ok());
        assert!(verify_registry_signature(b"x", sig, &key).is_err());
        assert!(verify_registry_signature(b"", "zz", &key).is_err());
        assert!(verify_registry_signature(b"", &sig[2..], &key).is_err());
        assert_eq!(decode_hex(REGISTRY_PUBLIC_KEY_HEX).unwrap().len(), 32);
    }

    #[tokio::test]
    async fn fetch_registry_enforces_ed25519_signature_and_falls_back_to_cache_on_tamper() {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_key: [u8; 32] = key_pair.public_key().as_ref().try_into().unwrap();

        let registry_url = OFFICIAL_REGISTRY_URL.to_string();
        let sig_url = format!("{registry_url}.sig");
        let valid_body = serde_json::to_vec(&json!({
            "registryVersion": "1.0",
            "generatedAt": "2026-12-13T00:00:00Z",
            "baseUrl": "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/",
            "plugins": []
        }))
        .unwrap();
        let valid_sig_hex: String = key_pair
            .sign(&valid_body)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();

        // 1. Missing/invalid signature without cache must fail.
        let tmp_err = TempDir::new("registry-sig-err");
        let reg_url_clone = registry_url.clone();
        let valid_body_clone = valid_body.clone();
        let failing_mgr = PluginManager::with_mock_transport(
            tmp_err.path().join("plugins"),
            registry_url.clone(),
            std::sync::Arc::new(move |url| {
                if url == reg_url_clone {
                    Ok(valid_body_clone.clone())
                } else {
                    Err("404 not found".to_string())
                }
            }),
        )
        .with_registry_public_key(pub_key);
        let err = failing_mgr
            .fetch_registry(true)
            .await
            .expect_err("missing .sig with no cache must fail");
        assert_eq!(err.code, "host.plugins.registryFetchFailed");

        // 2. Valid signature succeeds and writes local cache.
        let tmp_ok = TempDir::new("registry-sig-ok");
        let root_ok = tmp_ok.path().join("plugins");
        let reg_url_2 = registry_url.clone();
        let sig_url_2 = sig_url.clone();
        let valid_body_2 = valid_body.clone();
        let valid_sig_2 = format!("{valid_sig_hex}\n").into_bytes();
        let ok_mgr = PluginManager::with_mock_transport(
            root_ok.clone(),
            registry_url.clone(),
            std::sync::Arc::new(move |url| {
                if url == reg_url_2 {
                    Ok(valid_body_2.clone())
                } else if url == sig_url_2 {
                    Ok(valid_sig_2.clone())
                } else {
                    Err(format!("unexpected url: {url}"))
                }
            }),
        )
        .with_registry_public_key(pub_key);
        let fetched = ok_mgr
            .fetch_registry(true)
            .await
            .expect("valid signed registry must succeed");
        assert!(!fetched.from_cache);

        // 3. Tampered body on force refresh must be rejected and fall back to verified cache.
        let tampered_body = serde_json::to_vec(&json!({
            "registryVersion": "1.0",
            "generatedAt": "2026-12-13T01:00:00Z",
            "baseUrl": "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/",
            "plugins": []
        }))
        .unwrap();
        let reg_url_3 = registry_url.clone();
        let sig_url_3 = sig_url.clone();
        let valid_sig_3 = format!("{valid_sig_hex}\n").into_bytes();
        let tamper_mgr = PluginManager::with_mock_transport(
            root_ok,
            registry_url,
            std::sync::Arc::new(move |url| {
                if url == reg_url_3 {
                    Ok(tampered_body.clone())
                } else if url == sig_url_3 {
                    Ok(valid_sig_3.clone())
                } else {
                    Err(format!("unexpected url: {url}"))
                }
            }),
        )
        .with_registry_public_key(pub_key);
        let fallback = tamper_mgr
            .fetch_registry(true)
            .await
            .expect("tampered refresh should fall back to previously cached verified registry");
        assert!(fallback.from_cache);
        assert_eq!(fallback.registry.generated_at, "2026-12-13T00:00:00Z");
    }

    #[test]
    fn base64_encodes_rfc4648_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[tokio::test]
    async fn fetch_registry_hydrates_caches_verifies_and_prunes_plugin_icons() {
        let tmp = TempDir::new("registry-icons");
        let manifest = sample_manifest_bytes("themed-ai", "1.0.0");
        let mut light_png = valid_png_bytes();
        light_png.extend_from_slice(b"light");
        let mut dark_png = valid_png_bytes();
        dark_png.extend_from_slice(b"dark");
        let fake_svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec();

        let light_sha = sha256_hex(&light_png);
        let dark_sha = sha256_hex(&dark_png);
        let fake_svg_sha = sha256_hex(&fake_svg);

        // Pre-seed a stale icon cache entry to verify live fetches prune unused icons.
        let stale_cache_file = tmp
            .path()
            .join("icon-cache")
            .join("0000000000000000000000000000000000000000000000000000000000000000.png");
        write_file_atomic(&stale_cache_file, &valid_png_bytes()).unwrap();

        let mut files = BTreeMap::new();
        files.insert(
            "manifest.json".to_string(),
            FileDigest {
                sha256: sha256_hex(&manifest),
                bytes: manifest.len() as u64,
            },
        );
        files.insert(
            "logo-light.png".to_string(),
            FileDigest {
                sha256: light_sha.clone(),
                bytes: light_png.len() as u64,
            },
        );
        files.insert(
            "logo-dark.png".to_string(),
            FileDigest {
                sha256: dark_sha.clone(),
                bytes: dark_png.len() as u64,
            },
        );
        // Declared logo.png points at non-PNG SVG bytes (even with matching sha256) -> must be rejected.
        files.insert(
            "logo.png".to_string(),
            FileDigest {
                sha256: fake_svg_sha.clone(),
                bytes: fake_svg.len() as u64,
            },
        );

        let base_url = "https://example.invalid/plugins/".to_string();
        let registry_url = format!("{base_url}registry.json");
        let registry_bytes = sample_registry_bytes(&base_url, "themed-ai", "1.0.0", files);

        let online = Arc::new(AtomicBool::new(true));
        let icon_fetches = Arc::new(AtomicU64::new(0));
        let online_flag = Arc::clone(&online);
        let icon_fetches_clone = Arc::clone(&icon_fetches);
        let reg_url_clone = registry_url.clone();
        let light_url = format!("{base_url}themed-ai/logo-light.png");
        let dark_url = format!("{base_url}themed-ai/logo-dark.png");
        let bad_url = format!("{base_url}themed-ai/logo.png");
        let light_bytes = light_png.clone();
        let dark_bytes = dark_png.clone();
        let bad_bytes = fake_svg.clone();

        let manager = PluginManager::with_mock_transport(
            tmp.path().to_path_buf(),
            registry_url,
            Arc::new(move |url| {
                if !online_flag.load(Ordering::SeqCst) {
                    return Err("offline".to_string());
                }
                if url == reg_url_clone {
                    Ok(registry_bytes.clone())
                } else if url == light_url {
                    icon_fetches_clone.fetch_add(1, Ordering::SeqCst);
                    Ok(light_bytes.clone())
                } else if url == dark_url {
                    icon_fetches_clone.fetch_add(1, Ordering::SeqCst);
                    Ok(dark_bytes.clone())
                } else if url == bad_url {
                    icon_fetches_clone.fetch_add(1, Ordering::SeqCst);
                    Ok(bad_bytes.clone())
                } else {
                    Err(format!("unexpected url: {url}"))
                }
            }),
        );

        let first = manager.fetch_registry(true).await.expect("online fetch");
        assert!(!first.from_cache);
        let icons = first
            .plugin_icons
            .get("themed-ai")
            .expect("themed-ai icons hydrated");
        assert_eq!(
            icons.logo_light_data_url.as_deref(),
            Some(png_to_data_url(&light_png).as_str())
        );
        assert_eq!(
            icons.logo_dark_data_url.as_deref(),
            Some(png_to_data_url(&dark_png).as_str())
        );
        assert!(
            icons.logo_data_url.is_none(),
            "non-PNG SVG payload must be dropped"
        );
        assert!(tmp.path().join("icon-cache").join(format!("{light_sha}.png")).is_file());
        assert!(tmp.path().join("icon-cache").join(format!("{dark_sha}.png")).is_file());
        assert!(!tmp.path().join("icon-cache").join(format!("{fake_svg_sha}.png")).exists());
        assert!(!stale_cache_file.exists(), "stale icon cache file must be pruned");

        // Go offline and verify cached icons are served with zero additional network requests.
        let fetches_before_offline = icon_fetches.load(Ordering::SeqCst);
        online.store(false, Ordering::SeqCst);
        let offline = manager.fetch_registry(true).await.expect("offline fallback");
        assert!(offline.from_cache);
        assert_eq!(icon_fetches.load(Ordering::SeqCst), fetches_before_offline);
        let offline_icons = offline
            .plugin_icons
            .get("themed-ai")
            .expect("cached icons available offline");
        assert_eq!(
            offline_icons.logo_light_data_url.as_deref(),
            Some(png_to_data_url(&light_png).as_str())
        );
        assert_eq!(
            offline_icons.logo_dark_data_url.as_deref(),
            Some(png_to_data_url(&dark_png).as_str())
        );
    }

    #[test]
    fn allows_japanese_locale_pack_file_and_pins_registry_origin() {
        assert!(ALLOWED_PACK_FILES.contains(&"i18n/ja.json"));
        assert!(max_bytes_for_file("i18n/ja.json").is_some());
        assert!(validate_base_url(
            "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/packs/",
            OFFICIAL_REGISTRY_URL,
            false
        )
        .is_ok());
        assert!(validate_base_url(
            "https://evil.example.com/packs/",
            OFFICIAL_REGISTRY_URL,
            false
        )
        .is_err());
        assert!(validate_base_url(
            "https://raw.githubusercontent.com/attacker/evil-repo/main/packs/",
            OFFICIAL_REGISTRY_URL,
            false
        )
        .is_err());
        assert!(validate_base_url(
            "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/../../../attacker/evil/",
            OFFICIAL_REGISTRY_URL,
            false
        )
        .is_err());
        assert!(extract_url_origin("https://user@raw.githubusercontent.com/a").is_none());
    }
}
