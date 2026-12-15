use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;

use serde::Deserialize;

use crate::inventory::models::{
    InventorySourceKind, InventoryTrustTier, McpConfigFormat, RejectedInventorySource,
    ResolvedInventorySource,
};
use crate::models::{LocalizedMessage, LocalizedParam};
use crate::platform::{FileKind, PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath};
use crate::rules::BuiltInCatalog;
use crate::safety::SafetyGuard;
use crate::storage::{
    InstalledPluginSnapshot, PluginKind, PluginLoadStatus, PluginTrustTier,
};
use crate::utilities::sha256_hex;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuiltInInventoryEntry {
    client_id: String,
    platform: String,
    kind: InventorySourceKind,
    root: String,
    relative_path: String,
    format: Option<McpConfigFormat>,
    servers: Option<Vec<String>>,
}

struct CandidateSource {
    client_id: String,
    kind: InventorySourceKind,
    raw_path: String,
    format: Option<McpConfigFormat>,
    servers: Option<Vec<String>>,
    trust: InventoryTrustTier,
}

/// Merges built-in and active plugin inventory declarations and enforces the three validation gates
/// (structure, naming/format, and location/on-disk node kind) before any inventory scanner reads disk
/// (1:1 port of Swift `InventorySourceCatalog`).
pub struct InventorySourceCatalog;

impl InventorySourceCatalog {
    /// Standalone shared skills library client ID (`{home}/.agents/skills`). Never disabled by `disabled_built_in_ids`.
    pub const SHARED_LIBRARY_CLIENT_ID: &'static str = "agents";

    const BLOCKED_MCP_FILENAMES: &'static [&'static str] = &[
        "auth.json",
        "credentials.json",
        "oauth_creds.json",
        "google_accounts.json",
        "token.json",
        "tokens.json",
        "secrets.json",
        "secret.json",
        ".env",
        ".netrc",
        ".npmrc",
        ".pypirc",
        "cookies",
        "local state",
        "login data",
        "login data for account",
        "id_rsa",
        "id_ed25519",
    ];

    const BLOCKED_MCP_PREFIXES: &'static [&'static str] = &[".env.", "auth.json."];

    const BLOCKED_MCP_EXTENSIONS: &'static [&'static str] = &[
        ".db",
        ".sqlite",
        ".sqlite3",
        ".db-wal",
        ".db-shm",
        ".db-journal",
        ".env",
    ];

    /// Resolves and validates all built-in and active plugin inventory sources for `platform`.
    pub fn resolve(
        platform: &dyn PlatformAdapter,
        safety_guard: &SafetyGuard,
        disabled_built_in_ids: &HashSet<String>,
        plugins: &[InstalledPluginSnapshot],
    ) -> (Vec<ResolvedInventorySource>, Vec<RejectedInventorySource>) {
        let mut candidates: Vec<CandidateSource> = Vec::new();
        let platform_str = platform.platform().as_str();

        // 1. Built-in sources for the current platform (including shared "agents" library).
        for raw_entry in &BuiltInCatalog::embedded().inventory {
            let Ok(entry) = serde_json::from_value::<BuiltInInventoryEntry>(raw_entry.clone()) else {
                continue;
            };
            if entry.platform != platform_str {
                continue;
            }
            if entry.client_id != Self::SHARED_LIBRARY_CLIENT_ID
                && disabled_built_in_ids.contains(&entry.client_id)
            {
                continue;
            }
            candidates.push(CandidateSource {
                client_id: entry.client_id,
                kind: entry.kind,
                raw_path: format!("{{{}}}/{}", entry.root, entry.relative_path),
                format: entry.format,
                servers: entry.servers,
                trust: InventoryTrustTier::BuiltIn,
            });
        }

        // 2. Active, enabled plugin sources.
        for plugin in plugins {
            if !plugin.enabled || plugin.status != PluginLoadStatus::Active {
                continue;
            }
            let effective_client_id = match plugin.kind {
                PluginKind::Client => plugin.id.clone(),
                PluginKind::Extension => {
                    let ext = plugin
                        .extends_client_id
                        .clone()
                        .unwrap_or_else(|| plugin.id.clone());
                    if ext != Self::SHARED_LIBRARY_CLIENT_ID
                        && disabled_built_in_ids.contains(&ext)
                    {
                        continue;
                    }
                    ext
                }
            };

            let trust = if plugin.tampered || plugin.trust_tier == PluginTrustTier::LocalUnverified {
                InventoryTrustTier::LocalUnverified
            } else {
                InventoryTrustTier::OfficialRegistry
            };

            for declared in &plugin.inventory_sources {
                candidates.push(CandidateSource {
                    client_id: effective_client_id.clone(),
                    kind: declared.kind,
                    raw_path: declared.path.clone(),
                    format: declared.format,
                    servers: declared.servers.clone(),
                    trust,
                });
            }
        }

        let mut accepted: Vec<ResolvedInventorySource> = Vec::new();
        let mut rejected: Vec<RejectedInventorySource> = Vec::new();
        let mut seen_keys: HashSet<String> = HashSet::new();
        let mut seen_canonical_keys: HashSet<String> = HashSet::new();
        let ci = platform.paths_are_case_insensitive();

        for candidate in candidates {
            match Self::validate(&candidate, platform, safety_guard) {
                Err(rejection) => rejected.push(rejection),
                Ok(resolved_path) => {
                    let normalized = PlatformPath::normalize_path(&resolved_path);
                    let comparison_key = PlatformPath::comparison_key(&normalized, ci);
                    let dedupe_key = format!("{}|{}", candidate.kind.as_str(), comparison_key);
                    if seen_keys.contains(&dedupe_key) {
                        continue;
                    }

                    let mut canonical_dedupe_key: Option<String> = None;
                    if platform.identity(&resolved_path).is_ok() {
                        let canonical_path =
                            PlatformPath::normalize_path(&platform.resolve_symlinks(&resolved_path));
                        let canonical_key = PlatformPath::comparison_key(&canonical_path, ci);
                        let key = format!("{}|{}", candidate.kind.as_str(), canonical_key);
                        if seen_canonical_keys.contains(&key) {
                            continue;
                        }
                        canonical_dedupe_key = Some(key);
                    }

                    seen_keys.insert(dedupe_key);
                    if let Some(key) = canonical_dedupe_key {
                        seen_canonical_keys.insert(key);
                    }

                    let source_id = sha256_hex(
                        format!(
                            "inventory-source|{}|{}|{}",
                            candidate.client_id,
                            candidate.kind.as_str(),
                            comparison_key
                        )
                        .as_bytes(),
                    );
                    accepted.push(ResolvedInventorySource {
                        source_id,
                        client_id: candidate.client_id,
                        kind: candidate.kind,
                        path: resolved_path,
                        format: candidate.format,
                        servers: candidate.servers.unwrap_or_default(),
                        trust: candidate.trust,
                        allows_cleanup: candidate.trust.allows_cleanup(),
                    });
                }
            }
        }

        (accepted, rejected)
    }

    // MARK: - Three-Gate Validation

    fn validate(
        candidate: &CandidateSource,
        platform: &dyn PlatformAdapter,
        safety_guard: &SafetyGuard,
    ) -> Result<PathBuf, RejectedInventorySource> {
        // Gate 1: Structure (placeholder, relative path safety, no wildcards)
        let char_count = candidate.raw_path.chars().count();
        let Some((root, relative_path)) =
            ((4..=260).contains(&char_count)).then(|| Self::parse_placeholder_path(&candidate.raw_path)).flatten()
        else {
            return Err(Self::make_rejection(
                candidate,
                format!("盘点路径格式无效：{}", candidate.raw_path),
                "inventory.source.rejected.invalidStructure",
                BTreeMap::new(),
            ));
        };

        let placeholder = Self::allowed_placeholder(root, platform.platform());
        let Some(placeholder) = placeholder else {
            let mut extra = BTreeMap::new();
            extra.insert(
                "placeholder".to_string(),
                LocalizedParam::String(root.to_string()),
            );
            return Err(Self::make_rejection(
                candidate,
                format!("当前平台不支持路径占位符「{{{root}}}」：{}", candidate.raw_path),
                "inventory.source.rejected.unsupportedPlaceholder",
                extra,
            ));
        };

        if relative_path.contains('*') || !Self::is_safe_relative_path(relative_path, platform.platform())
        {
            return Err(Self::make_rejection(
                candidate,
                format!("盘点相对路径不安全或包含通配符：{}", candidate.raw_path),
                "inventory.source.rejected.unsafeRelativePath",
                BTreeMap::new(),
            ));
        }

        let Some(base_path) = platform.resolve(placeholder) else {
            let mut extra = BTreeMap::new();
            extra.insert(
                "placeholder".to_string(),
                LocalizedParam::String(root.to_string()),
            );
            return Err(Self::make_rejection(
                candidate,
                format!("无法解析路径占位符「{{{root}}}」：{}", candidate.raw_path),
                "inventory.source.rejected.unresolvablePlaceholder",
                extra,
            ));
        };

        // Gate 2: Naming & Format
        let components: Vec<&str> = relative_path.split('/').collect();
        let Some(&last_component_raw) = components.last() else {
            return Err(Self::make_rejection(
                candidate,
                format!("盘点路径缺少末级名称：{}", candidate.raw_path),
                "inventory.source.rejected.invalidStructure",
                BTreeMap::new(),
            ));
        };
        if last_component_raw.is_empty() {
            return Err(Self::make_rejection(
                candidate,
                format!("盘点路径缺少末级名称：{}", candidate.raw_path),
                "inventory.source.rejected.invalidStructure",
                BTreeMap::new(),
            ));
        }
        let last_component = last_component_raw.to_lowercase();

        match candidate.kind {
            InventorySourceKind::SkillsRoot => {
                if candidate.format.is_some()
                    || !candidate.servers.as_deref().unwrap_or(&[]).is_empty()
                {
                    return Err(Self::make_rejection(
                        candidate,
                        format!(
                            "skillsRoot 源不得包含 format 或 servers 字段：{}",
                            candidate.raw_path
                        ),
                        "inventory.source.rejected.invalidSkillsRootDeclaration",
                        BTreeMap::new(),
                    ));
                }
                if last_component != "skills" {
                    return Err(Self::make_rejection(
                        candidate,
                        format!("skillsRoot 末级目录名必须为 skills：{}", candidate.raw_path),
                        "inventory.source.rejected.invalidSkillsRootName",
                        BTreeMap::new(),
                    ));
                }
            }
            InventorySourceKind::McpConfig => {
                let Some(format) = candidate.format else {
                    return Err(Self::make_rejection(
                        candidate,
                        format!("mcpConfig 缺少有效的 format 或 servers 声明：{}", candidate.raw_path),
                        "inventory.source.rejected.invalidMCPDeclaration",
                        BTreeMap::new(),
                    ));
                };
                let Some(ref servers) = candidate.servers else {
                    return Err(Self::make_rejection(
                        candidate,
                        format!("mcpConfig 缺少有效的 format 或 servers 声明：{}", candidate.raw_path),
                        "inventory.source.rejected.invalidMCPDeclaration",
                        BTreeMap::new(),
                    ));
                };
                if !(1..=8).contains(&servers.len())
                    || !servers.iter().all(|s| Self::is_valid_mcp_servers_path(s))
                {
                    return Err(Self::make_rejection(
                        candidate,
                        format!("mcpConfig 缺少有效的 format 或 servers 声明：{}", candidate.raw_path),
                        "inventory.source.rejected.invalidMCPDeclaration",
                        BTreeMap::new(),
                    ));
                }
                if Self::is_blocked_mcp_filename(&last_component) {
                    return Err(Self::make_rejection(
                        candidate,
                        format!("mcpConfig 命中凭据或数据库文件名黑名单：{}", candidate.raw_path),
                        "inventory.source.rejected.blockedFilename",
                        BTreeMap::new(),
                    ));
                }
                if !Self::matches_mcp_extension(&last_component, format) {
                    let mut extra = BTreeMap::new();
                    extra.insert(
                        "format".to_string(),
                        LocalizedParam::String(format.as_str().to_string()),
                    );
                    return Err(Self::make_rejection(
                        candidate,
                        format!(
                            "mcpConfig 文件扩展名与格式「{}」不匹配：{}",
                            format.as_str(),
                            candidate.raw_path
                        ),
                        "inventory.source.rejected.extensionMismatch",
                        extra,
                    ));
                }
            }
        }

        // Construct resolved path from base_path + validated relative components.
        let mut resolved_path = base_path;
        for component in &components {
            resolved_path.push(component);
        }
        let resolved_path = PlatformPath::to_path_buf(&PlatformPath::normalize_path(&resolved_path));

        // Gate 3: Location (SafetyGuard.validate_built_in_container) & on-disk node kind check.
        let location_decision = safety_guard.validate_built_in_container(&resolved_path);
        if !location_decision.is_allowed() {
            let reason = location_decision
                .block_reason()
                .map(str::to_string)
                .unwrap_or_else(|| format!("盘点路径位于受保护目录：{}", candidate.raw_path));
            let message = location_decision
                .localized_reason()
                .cloned()
                .unwrap_or_else(|| {
                    let mut params = BTreeMap::new();
                    params.insert(
                        "path".to_string(),
                        LocalizedParam::String(candidate.raw_path.clone()),
                    );
                    LocalizedMessage::with_params("inventory.source.rejected.unsafeLocation", params)
                });
            return Err(RejectedInventorySource {
                client_id: candidate.client_id.clone(),
                kind: candidate.kind,
                raw_path: candidate.raw_path.clone(),
                reason,
                reason_message: message,
            });
        }

        if let Ok(identity) = platform.identity(&resolved_path) {
            if identity.kind.is_link_or_reparse_point() || identity.kind.is_special_node() {
                return Err(Self::make_rejection(
                    candidate,
                    format!(
                        "盘点路径是符号链接、重解析点或特殊节点，已拒绝：{}",
                        candidate.raw_path
                    ),
                    "inventory.source.rejected.symlinkOrSpecial",
                    BTreeMap::new(),
                ));
            }
            match candidate.kind {
                InventorySourceKind::SkillsRoot if identity.kind != FileKind::Directory => {
                    return Err(Self::make_rejection(
                        candidate,
                        format!("skillsRoot 路径不是目录：{}", candidate.raw_path),
                        "inventory.source.rejected.notDirectory",
                        BTreeMap::new(),
                    ));
                }
                InventorySourceKind::McpConfig if identity.kind != FileKind::Regular => {
                    return Err(Self::make_rejection(
                        candidate,
                        format!("mcpConfig 路径不是常规文件：{}", candidate.raw_path),
                        "inventory.source.rejected.notRegularFile",
                        BTreeMap::new(),
                    ));
                }
                _ => {}
            }
        }

        Ok(resolved_path)
    }

    // MARK: - Helpers

    fn allowed_placeholder(root: &str, platform: PlatformKind) -> Option<PathPlaceholder> {
        match (platform, root) {
            (PlatformKind::Macos, "home") => Some(PathPlaceholder::Home),
            (PlatformKind::Macos, "tmp") => Some(PathPlaceholder::Tmp),
            (PlatformKind::Macos, "appSupport") => Some(PathPlaceholder::AppSupport),
            (PlatformKind::Macos, "caches") => Some(PathPlaceholder::Caches),
            (PlatformKind::Macos, "logs") => Some(PathPlaceholder::Logs),
            (PlatformKind::Windows, "home") => Some(PathPlaceholder::Home),
            (PlatformKind::Windows, "tmp") => Some(PathPlaceholder::Tmp),
            (PlatformKind::Windows, "appData") => Some(PathPlaceholder::AppData),
            (PlatformKind::Windows, "localAppData") => Some(PathPlaceholder::LocalAppData),
            (PlatformKind::Linux, "home") => Some(PathPlaceholder::Home),
            (PlatformKind::Linux, "tmp") => Some(PathPlaceholder::Tmp),
            (PlatformKind::Linux, "xdgConfig") => Some(PathPlaceholder::XdgConfig),
            (PlatformKind::Linux, "xdgCache") => Some(PathPlaceholder::XdgCache),
            (PlatformKind::Linux, "xdgData") => Some(PathPlaceholder::XdgData),
            _ => None,
        }
    }

    fn parse_placeholder_path(raw: &str) -> Option<(&str, &str)> {
        let rest = raw.strip_prefix('{')?;
        let close = rest.find('}')?;
        let root = &rest[..close];
        if root.is_empty() || !root.bytes().all(|b| b.is_ascii_alphabetic()) {
            return None;
        }
        let after = &rest[close + 1..];
        let rel = after.strip_prefix('/')?;
        if rel.is_empty() {
            return None;
        }
        Some((root, rel))
    }

    fn is_safe_relative_path(relative_path: &str, platform: PlatformKind) -> bool {
        if relative_path.is_empty() {
            return false;
        }
        for component in relative_path.split('/') {
            if component.is_empty() || component == "." || component == ".." {
                return false;
            }
            for &b in component.as_bytes() {
                if b < 0x20 || matches!(b, b'~' | b'\\' | b'{' | b'}' | b':') {
                    return false;
                }
            }
            if platform == PlatformKind::Windows {
                if component.ends_with(' ') || component.ends_with('.') {
                    return false;
                }
                for &b in component.as_bytes() {
                    if matches!(b, b'*' | b'?' | b'<' | b'>' | b'|' | b'"') {
                        return false;
                    }
                }
            }
        }
        true
    }

    fn is_blocked_mcp_filename(lowercased: &str) -> bool {
        if Self::BLOCKED_MCP_FILENAMES.contains(&lowercased) {
            return true;
        }
        if Self::BLOCKED_MCP_PREFIXES
            .iter()
            .any(|prefix| lowercased.starts_with(prefix))
        {
            return true;
        }
        Self::BLOCKED_MCP_EXTENSIONS
            .iter()
            .any(|ext| lowercased.ends_with(ext))
    }

    fn matches_mcp_extension(lowercased: &str, format: McpConfigFormat) -> bool {
        match format {
            McpConfigFormat::Json => lowercased.ends_with(".json"),
            McpConfigFormat::Jsonc => {
                lowercased.ends_with(".json") || lowercased.ends_with(".jsonc")
            }
            McpConfigFormat::Toml => lowercased.ends_with(".toml"),
        }
    }

    fn is_valid_mcp_servers_path(expr: &str) -> bool {
        let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
        let mut segments = expr.split('.');
        let Some(first) = segments.next() else {
            return false;
        };
        if first.is_empty() || !first.bytes().all(is_ident) {
            return false;
        }
        let mut wildcard_count = 0usize;
        for seg in segments {
            if seg == "*" {
                wildcard_count += 1;
                if wildcard_count > 1 {
                    return false;
                }
            } else if seg.is_empty() || !seg.bytes().all(is_ident) {
                return false;
            }
        }
        true
    }

    fn make_rejection(
        candidate: &CandidateSource,
        reason: String,
        key: &str,
        mut extra_params: BTreeMap<String, LocalizedParam>,
    ) -> RejectedInventorySource {
        extra_params.insert(
            "path".to_string(),
            LocalizedParam::String(candidate.raw_path.clone()),
        );
        RejectedInventorySource {
            client_id: candidate.client_id.clone(),
            kind: candidate.kind,
            raw_path: candidate.raw_path.clone(),
            reason,
            reason_message: LocalizedMessage::with_params(key, extra_params),
        }
    }
}
