use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::models::{
    CleanupRecommendation, InventorySourceKind, LocalizedMessage, LocalizedParam,
    RuleSafetyProfile, ScanCategory, ScanTargetMode,
};
use crate::platform::{HostPlatformAdapter, PlatformAdapter, PlatformKind, PlatformPath};
use crate::rules::{
    AIClientProfile, ProfileKind, ProjectSpaceHint, PromptExtractionRule, ScanRule,
    SessionMetadataRule, TempSignatureMatcher,
};
use crate::safety::{SafetyDecision, SafetyGuard};
use crate::storage::{
    ClientPackStore, ClientPackValidation, DeclaredInventorySource, DroppedPluginRule,
    InstalledPluginSnapshot, McpConfigFormat, PluginKind, PluginLoadStatus, PluginLocaleBundle,
    PluginStateFile, PluginTrustTier,
};
use crate::uninstall::install_catalog::{
    parse_path_placeholder, parse_placeholder_path, ClientInstallSpec, InstallRuleCatalog,
};
use crate::utilities::{encode_base64, sha256_hex};

/// Loaded plugin metadata snapshots plus the merged scan profiles, install specs, and inventory sources.
/// 1:1 port of Swift `LoadedPluginCatalog`.
#[derive(Debug, Clone)]
pub struct LoadedPluginCatalog {
    pub snapshots: Vec<InstalledPluginSnapshot>,
    pub merged_profiles: Vec<AIClientProfile>,
    pub merged_install_specs: HashMap<String, ClientInstallSpec>,
    pub plugin_inventory_sources: HashMap<String, Vec<DeclaredInventorySource>>,
}

/// Validates installed Client Pack v1 directories, enforces two-tier trust & SHA-256 tamper downgrade,
/// expands templates, filters rules through `SafetyGuard`, and merges active packs with built-in catalogs.
/// 1:1 port of Swift `ClientPackLoader`.
#[derive(Clone)]
pub struct ClientPackLoader {
    pub platform: Arc<dyn PlatformAdapter>,
    pub safety_guard: SafetyGuard,
    pub store: ClientPackStore,
    pub current_core_version: String,
}

impl ClientPackLoader {
    /// Mirrors Swift `ClientPackLoader.currentCoreVersion`:
    /// an unversioned build (`"dev"`) uses the v1 client-pack compatibility baseline `"2.0.0"`.
    pub fn default_core_version() -> String {
        if crate::CORE_VERSION == "dev" {
            "2.0.0".to_string()
        } else {
            crate::CORE_VERSION.to_string()
        }
    }

    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        safety_guard: Option<SafetyGuard>,
        store: Option<ClientPackStore>,
        current_core_version: Option<String>,
    ) -> Self {
        let safety_guard = safety_guard
            .unwrap_or_else(|| SafetyGuard::new(Arc::clone(&platform), None, HashSet::new()));
        let store = store.unwrap_or_else(|| ClientPackStore::new(Arc::clone(&platform), None));
        let current_core_version =
            current_core_version.unwrap_or_else(Self::default_core_version);
        Self {
            platform,
            safety_guard,
            store,
            current_core_version,
        }
    }

    pub fn with_host() -> Self {
        Self::new(Arc::new(HostPlatformAdapter::new()), None, None, None)
    }

    pub fn load_and_merge(
        &self,
        built_in_profiles: &[AIClientProfile],
        built_in_install_specs: &HashMap<String, ClientInstallSpec>,
    ) -> LoadedPluginCatalog {
        let state = self.store.load_state();
        let pack_dirs = self.store.installed_plugin_directories();
        let built_in_ids: HashSet<String> =
            built_in_profiles.iter().map(|p| p.id.clone()).collect();

        let mut merged_profiles = built_in_profiles.to_vec();
        let mut merged_install_specs = built_in_install_specs.clone();
        let mut plugin_inventory_sources: HashMap<String, Vec<DeclaredInventorySource>> =
            HashMap::new();
        let mut profile_index_by_id: HashMap<String, usize> = merged_profiles
            .iter()
            .enumerate()
            .map(|(idx, p)| (p.id.clone(), idx))
            .collect();

        let mut snapshots_by_slot: HashMap<usize, InstalledPluginSnapshot> = HashMap::new();
        let mut pending_clients: Vec<(usize, ParsedPack)> = Vec::new();
        let mut pending_extensions: Vec<(usize, ParsedPack)> = Vec::new();

        for (slot, pack_dir) in pack_dirs.iter().enumerate() {
            match self.parse_pack(pack_dir, &state) {
                ParseOutcome::Finalized(snapshot) => {
                    snapshots_by_slot.insert(slot, snapshot);
                }
                ParseOutcome::ActiveCandidate(pack) => match pack.manifest.kind {
                    PluginKind::Client => pending_clients.push((slot, pack)),
                    PluginKind::Extension => pending_extensions.push((slot, pack)),
                },
            }
        }

        let current_platform_key = self.platform.platform().as_str();

        // Pass 1: Merge active client packs (sorted by directory/id).
        for (slot, pack) in pending_clients {
            let manifest = &pack.manifest;
            if built_in_ids.contains(&manifest.id) {
                snapshots_by_slot.insert(
                    slot,
                    self.make_error_snapshot(
                        &pack,
                        None,
                        format!("插件 ID「{}」与内置客户端冲突", manifest.id),
                        LocalizedMessage::new("plugin.error.idConflictsWithBuiltIn"),
                    ),
                );
                continue;
            }
            if profile_index_by_id.contains_key(&manifest.id) {
                snapshots_by_slot.insert(
                    slot,
                    self.make_error_snapshot(
                        &pack,
                        None,
                        format!("插件 ID「{}」重复", manifest.id),
                        LocalizedMessage::new("plugin.error.duplicateId"),
                    ),
                );
                continue;
            }

            let current_inventory = manifest
                .inventory
                .as_ref()
                .and_then(|inv| inv.get(current_platform_key))
                .cloned()
                .unwrap_or_default();

            let Some(current_platform_entry) = manifest.platforms.get(current_platform_key) else {
                if !current_inventory.is_empty() {
                    plugin_inventory_sources
                        .entry(manifest.id.clone())
                        .or_default()
                        .extend(current_inventory.iter().cloned());
                }
                snapshots_by_slot.insert(
                    slot,
                    self.make_active_snapshot(&pack, 0, Vec::new(), false, current_inventory),
                );
                continue;
            };

            match self.compile_rules(&current_platform_entry.rules, true) {
                Err(error) => {
                    snapshots_by_slot.insert(
                        slot,
                        self.make_error_snapshot(&pack, None, error.reason, error.message),
                    );
                }
                Ok(rule_outcome) => {
                    let valid_rules = rule_outcome.valid_rules;
                    let dropped_rules = rule_outcome.dropped_rules;
                    let repo_worktree_paths =
                        self.additional_repo_worktree_paths(&manifest.repo_worktree_paths, &[]);

                    if !valid_rules.is_empty() || !repo_worktree_paths.is_empty() {
                        let profile = AIClientProfile {
                            id: manifest.id.clone(),
                            name: manifest.name.clone(),
                            symbol_name: manifest
                                .symbol_name
                                .clone()
                                .unwrap_or_else(|| "puzzlepiece.extension".to_string()),
                            accent_token: manifest.id.clone(),
                            description: manifest.description.clone(),
                            protected_summary: manifest
                                .protected_summary
                                .clone()
                                .unwrap_or_default(),
                            rules: valid_rules.clone(),
                            temp_signatures: manifest.temp_signatures.clone().unwrap_or_default(),
                            kind: ProfileKind::BuiltInClient,
                            repo_worktree_paths,
                            project_space_hints: manifest.project_space_hints.clone(),
                            temp_lock_markers: manifest.temp_lock_markers.clone(),
                            session_index_adapter: None,
                        };
                        profile_index_by_id.insert(manifest.id.clone(), merged_profiles.len());
                        merged_profiles.push(profile);
                    }

                    let mut uninstall_active = false;
                    if pack.effective_trust_tier == PluginTrustTier::OfficialRegistry
                        && !valid_rules.is_empty()
                    {
                        if let Some(ref raw_uninstall) = current_platform_entry.uninstall {
                            if is_non_empty_uninstall_object(raw_uninstall) {
                                if let Ok(raw_bytes) = serde_json::to_vec(raw_uninstall) {
                                    if let Ok(spec) = InstallRuleCatalog::decode_plugin_spec(
                                        &manifest.id,
                                        &raw_bytes,
                                        self.platform.as_ref(),
                                    ) {
                                        if spec.has_any_entries() {
                                            merged_install_specs.insert(manifest.id.clone(), spec);
                                            uninstall_active = true;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if !current_inventory.is_empty() {
                        plugin_inventory_sources
                            .entry(manifest.id.clone())
                            .or_default()
                            .extend(current_inventory.iter().cloned());
                    }

                    snapshots_by_slot.insert(
                        slot,
                        self.make_active_snapshot(
                            &pack,
                            valid_rules.len(),
                            dropped_rules,
                            uninstall_active,
                            current_inventory,
                        ),
                    );
                }
            }
        }

        // Pass 2: Merge active extension packs (append-only, sorted by directory/id).
        for (slot, pack) in pending_extensions {
            let manifest = &pack.manifest;
            let Some(ref target_id) = manifest.extends_client_id else {
                snapshots_by_slot.insert(
                    slot,
                    self.make_error_snapshot(
                        &pack,
                        None,
                        "扩展目标客户端不存在：".to_string(),
                        LocalizedMessage::new("plugin.error.targetClientMissing"),
                    ),
                );
                continue;
            };
            let Some(&target_index) = profile_index_by_id.get(target_id) else {
                snapshots_by_slot.insert(
                    slot,
                    self.make_error_snapshot(
                        &pack,
                        None,
                        format!("扩展目标客户端不存在：{target_id}"),
                        LocalizedMessage::new("plugin.error.targetClientMissing"),
                    ),
                );
                continue;
            };

            let current_inventory = manifest
                .inventory
                .as_ref()
                .and_then(|inv| inv.get(current_platform_key))
                .cloned()
                .unwrap_or_default();

            let Some(current_platform_entry) = manifest.platforms.get(current_platform_key) else {
                if !current_inventory.is_empty() {
                    plugin_inventory_sources
                        .entry(target_id.clone())
                        .or_default()
                        .extend(current_inventory.iter().cloned());
                }
                snapshots_by_slot.insert(
                    slot,
                    self.make_active_snapshot(&pack, 0, Vec::new(), false, current_inventory),
                );
                continue;
            };

            match self.compile_rules(&current_platform_entry.rules, false) {
                Err(error) => {
                    snapshots_by_slot.insert(
                        slot,
                        self.make_error_snapshot(&pack, None, error.reason, error.message),
                    );
                }
                Ok(rule_outcome) => {
                    let target_profile = &merged_profiles[target_index];
                    let target_existing_rule_ids: HashSet<String> =
                        target_profile.rules.iter().map(|r| r.id.clone()).collect();
                    let mut appended_rules: Vec<ScanRule> = Vec::new();
                    let mut dropped_rules = rule_outcome.dropped_rules;

                    for rule in rule_outcome.valid_rules {
                        if target_existing_rule_ids.contains(&rule.id) {
                            dropped_rules.push(DroppedPluginRule {
                                rule_id: rule.id.clone(),
                                path: rule.path.clone(),
                                reason: format!("规则 ID 与目标客户端已有规则冲突：{}", rule.id),
                                reason_message: Some(LocalizedMessage::with_param(
                                    "plugin.rule.dropped.idCollision",
                                    "ruleID",
                                    LocalizedParam::String(rule.id),
                                )),
                            });
                        } else {
                            appended_rules.push(rule);
                        }
                    }

                    let extra_signatures: Vec<TempSignatureMatcher> = manifest
                        .temp_signatures
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .filter(|sig| !target_profile.temp_signatures.contains(sig))
                        .cloned()
                        .collect();
                    let extra_repo_worktree_paths = self.additional_repo_worktree_paths(
                        &manifest.repo_worktree_paths,
                        &target_profile.repo_worktree_paths,
                    );

                    if !appended_rules.is_empty()
                        || !extra_signatures.is_empty()
                        || !extra_repo_worktree_paths.is_empty()
                    {
                        let target = &mut merged_profiles[target_index];
                        target.rules.extend(appended_rules.iter().cloned());
                        target.temp_signatures.extend(extra_signatures);
                        target.repo_worktree_paths.extend(extra_repo_worktree_paths);
                    }

                    if !current_inventory.is_empty() {
                        plugin_inventory_sources
                            .entry(target_id.clone())
                            .or_default()
                            .extend(current_inventory.iter().cloned());
                    }

                    snapshots_by_slot.insert(
                        slot,
                        self.make_active_snapshot(
                            &pack,
                            appended_rules.len(),
                            dropped_rules,
                            false,
                            current_inventory,
                        ),
                    );
                }
            }
        }

        let ordered_snapshots: Vec<InstalledPluginSnapshot> = (0..pack_dirs.len())
            .filter_map(|slot| snapshots_by_slot.remove(&slot))
            .collect();

        LoadedPluginCatalog {
            snapshots: ordered_snapshots,
            merged_profiles,
            merged_install_specs,
            plugin_inventory_sources,
        }
    }

    // MARK: - Pack Parsing & Validation

    fn parse_pack(&self, pack_dir: &Path, state: &PluginStateFile) -> ParseOutcome {
        let dir_name = pack_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        let state_record = state.plugins.get(&dir_name);
        let enabled = state_record.map(|r| r.enabled).unwrap_or(true);
        let stored_trust_tier = state_record
            .map(|r| r.trust_tier)
            .unwrap_or(PluginTrustTier::LocalUnverified);

        let Some(manifest_data) = self.store.read_whitelisted_file(
            pack_dir,
            "manifest.json",
            ClientPackValidation::MAX_MANIFEST_BYTES,
        ) else {
            return ParseOutcome::Finalized(InstalledPluginSnapshot {
                id: dir_name.clone(),
                kind: PluginKind::Client,
                extends_client_id: None,
                version: String::new(),
                name: dir_name,
                author: None,
                homepage: None,
                description: String::new(),
                enabled,
                status: PluginLoadStatus::Error,
                trust_tier: PluginTrustTier::LocalUnverified,
                tampered: false,
                rule_count: 0,
                dropped_rules: Vec::new(),
                has_uninstall: false,
                uninstall_active: false,
                accent_color: None,
                logo_data_url: None,
                logo_light_data_url: None,
                logo_dark_data_url: None,
                locales: BTreeMap::new(),
                inventory_sources: Vec::new(),
                error_reason: Some("缺少或无法读取 manifest.json".to_string()),
                error_message: Some(LocalizedMessage::new("plugin.error.manifestUnreadable")),
            });
        };

        // Verify SHA-256 integrity for officialRegistry packs before trusting manifest contents.
        let (effective_trust_tier, tampered) =
            if stored_trust_tier == PluginTrustTier::OfficialRegistry {
                let actual_sha = sha256_hex(&manifest_data);
                let expected_sha = state_record
                    .and_then(|r| r.manifest_sha256.as_deref())
                    .map(str::to_lowercase);
                if matches!(expected_sha.as_deref(), Some(exp) if !exp.is_empty() && exp == actual_sha)
                {
                    (PluginTrustTier::OfficialRegistry, false)
                } else {
                    (PluginTrustTier::LocalUnverified, true)
                }
            } else {
                (PluginTrustTier::LocalUnverified, false)
            };

        let manifest = match parse_raw_plugin_manifest(&manifest_data) {
            Ok(m) => m,
            Err(err) => {
                return ParseOutcome::Finalized(InstalledPluginSnapshot {
                    id: dir_name.clone(),
                    kind: PluginKind::Client,
                    extends_client_id: None,
                    version: String::new(),
                    name: dir_name,
                    author: None,
                    homepage: None,
                    description: String::new(),
                    enabled,
                    status: PluginLoadStatus::Error,
                    trust_tier: effective_trust_tier,
                    tampered,
                    rule_count: 0,
                    dropped_rules: Vec::new(),
                    has_uninstall: false,
                    uninstall_active: false,
                    accent_color: None,
                    logo_data_url: None,
                    logo_light_data_url: None,
                    logo_dark_data_url: None,
                    locales: BTreeMap::new(),
                    inventory_sources: Vec::new(),
                    error_reason: Some(format!("manifest.json 解析失败：{err}")),
                    error_message: Some(LocalizedMessage::new("plugin.error.invalidManifest")),
                });
            }
        };

        let logo_data_url = self.load_png_data_url(pack_dir, "logo.png");
        let logo_light_data_url = self.load_png_data_url(pack_dir, "logo-light.png");
        let logo_dark_data_url = self.load_png_data_url(pack_dir, "logo-dark.png");
        let locales = self.load_locale_bundles(pack_dir);

        let current_platform_entry = manifest.platforms.get(self.platform.platform().as_str());
        let has_uninstall = current_platform_entry
            .and_then(|e| e.uninstall.as_ref())
            .is_some_and(is_non_empty_uninstall_object);

        let parsed = ParsedPack {
            manifest,
            enabled,
            effective_trust_tier,
            tampered,
            has_uninstall,
            logo_data_url,
            logo_light_data_url,
            logo_dark_data_url,
            locales,
        };

        if parsed.manifest.schema_version != "1.0" {
            let v = parsed.manifest.schema_version.clone();
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                format!("不支持的插件清单版本：{v}"),
                LocalizedMessage::new("plugin.error.unsupportedSchemaVersion"),
            ));
        }

        if !ClientPackValidation::is_valid_plugin_id(&parsed.manifest.id) {
            let id = parsed.manifest.id.clone();
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                format!("无效的插件 ID：{id}"),
                LocalizedMessage::new("plugin.error.invalidId"),
            ));
        }

        if dir_name != parsed.manifest.id {
            let id = parsed.manifest.id.clone();
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                Some(dir_name.clone()),
                format!("插件目录名「{dir_name}」与清单 ID「{id}」不一致"),
                LocalizedMessage::new("plugin.error.directoryMismatch"),
            ));
        }

        if parse_semver(&parsed.manifest.version).is_none() {
            let v = parsed.manifest.version.clone();
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                format!("无效的插件版本号：{v}"),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        let core_parts: Vec<&str> = self.current_core_version.split("-dev.").collect();
        let is_dev_build = core_parts.len() == 2
            && core_parts[1].parse::<i64>().is_ok_and(|n| n >= 0);
        let release_version = if is_dev_build {
            core_parts[0]
        } else {
            self.current_core_version.as_str()
        };
        let (Some(required_core), Some(running_core)) = (
            parse_semver(&parsed.manifest.min_core_version),
            parse_semver(release_version),
        ) else {
            let min_v = parsed.manifest.min_core_version.clone();
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                format!("无效的 minCoreVersion：{min_v}"),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        };

        // Disabled packs skip merge and compatibility/rule evaluation once identity is verified.
        if !enabled {
            let m = &parsed.manifest;
            return ParseOutcome::Finalized(InstalledPluginSnapshot {
                id: m.id.clone(),
                kind: m.kind,
                extends_client_id: m.extends_client_id.clone(),
                version: m.version.clone(),
                name: m.name.clone(),
                author: m.author.clone(),
                homepage: sanitized_homepage(m.homepage.as_deref()),
                description: m.description.clone(),
                enabled: false,
                status: PluginLoadStatus::Disabled,
                trust_tier: parsed.effective_trust_tier,
                tampered: parsed.tampered,
                rule_count: 0,
                dropped_rules: Vec::new(),
                has_uninstall: parsed.has_uninstall,
                uninstall_active: false,
                accent_color: m
                    .accent_color
                    .as_deref()
                    .filter(|c| ClientPackValidation::is_valid_hex_color(c))
                    .map(ToString::to_string),
                logo_data_url: parsed.logo_data_url,
                logo_light_data_url: parsed.logo_light_data_url,
                logo_dark_data_url: parsed.logo_dark_data_url,
                locales: parsed.locales,
                inventory_sources: Vec::new(),
                error_reason: None,
                error_message: None,
            });
        }

        if running_core < required_core || (is_dev_build && running_core == required_core) {
            let min_v = parsed.manifest.min_core_version.clone();
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                format!(
                    "插件需要核心版本 {min_v}，当前版本为 {}",
                    self.current_core_version
                ),
                LocalizedMessage::new("plugin.error.coreVersionTooOld"),
            ));
        }

        let m = &parsed.manifest;
        if m.name.is_empty()
            || m.name.chars().count() > 64
            || m.description.is_empty()
            || m.description.chars().count() > 300
        {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件名称或描述超出允许长度范围".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        if let Some(ref author) = m.author {
            if author.is_empty() || author.chars().count() > 64 {
                return ParseOutcome::Finalized(self.make_error_snapshot(
                    &parsed,
                    None,
                    "插件作者字段格式无效".to_string(),
                    LocalizedMessage::new("plugin.error.invalidManifest"),
                ));
            }
        }

        if let Some(ref homepage) = m.homepage {
            if !is_valid_https_url(homepage) {
                return ParseOutcome::Finalized(self.make_error_snapshot(
                    &parsed,
                    None,
                    "插件主页链接必须使用 https:// 协议".to_string(),
                    LocalizedMessage::new("plugin.error.invalidManifest"),
                ));
            }
        }

        if let Some(ref accent) = m.accent_color {
            if !ClientPackValidation::is_valid_hex_color(accent) {
                return ParseOutcome::Finalized(self.make_error_snapshot(
                    &parsed,
                    None,
                    format!("插件主题色格式无效：{accent}"),
                    LocalizedMessage::new("plugin.error.invalidManifest"),
                ));
            }
        }

        if let Some(ref symbol_name) = m.symbol_name {
            if symbol_name.is_empty() || symbol_name.chars().count() > 64 {
                return ParseOutcome::Finalized(self.make_error_snapshot(
                    &parsed,
                    None,
                    "插件图标符号名格式无效".to_string(),
                    LocalizedMessage::new("plugin.error.invalidManifest"),
                ));
            }
        }

        if let Some(ref temp_signatures) = m.temp_signatures {
            if temp_signatures.len() > 32
                || !temp_signatures.iter().all(is_valid_temp_signature)
            {
                return ParseOutcome::Finalized(self.make_error_snapshot(
                    &parsed,
                    None,
                    "插件 tempSignatures 配置无效".to_string(),
                    LocalizedMessage::new("plugin.error.invalidManifest"),
                ));
            }
        }

        if m.repo_worktree_paths.len() > 8
            || !m
                .repo_worktree_paths
                .iter()
                .all(|p| is_valid_repo_worktree_path(p))
        {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件 repoWorktreePaths 配置无效".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        if m.project_space_hints.len() > 8
            || !m.project_space_hints.iter().all(ProjectSpaceHint::is_valid)
            || (m.kind == PluginKind::Extension && m.has_project_space_hints)
        {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件 projectSpaceHints 配置无效".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        if m.temp_lock_markers.len() > 16
            || !m
                .temp_lock_markers
                .iter()
                .all(|s| ClientPackValidation::is_portable_component(s))
            || (m.kind == PluginKind::Extension && m.has_temp_lock_markers)
            || m.has_shared_temp_lock_markers
        {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件临时锁标记配置无效".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        let has_invalid_session_metadata = m.platforms.values().any(|entry| {
            entry.rules.iter().any(|rule| match rule {
                RawRuleEntry::Direct(direct) => direct
                    .session_metadata
                    .as_ref()
                    .is_some_and(|sm| !sm.is_valid_for_client_pack()),
                RawRuleEntry::Template(_) => false,
            })
        });
        if m.has_session_index_adapter
            || m.has_encoded_project_name_markers
            || has_invalid_session_metadata
        {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件会话元数据配置无效".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        if m.has_client_data_protection {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件不能声明内置客户端数据保护".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        if let Some(ref inventory) = m.inventory {
            if !is_valid_inventory(inventory) {
                return ParseOutcome::Finalized(self.make_error_snapshot(
                    &parsed,
                    None,
                    "插件 inventory 配置无效".to_string(),
                    LocalizedMessage::new("plugin.error.invalidManifest"),
                ));
            }
        }

        if m.platforms.is_empty()
            || !m
                .platforms
                .keys()
                .all(|k| matches!(k.as_str(), "macos" | "windows" | "linux"))
        {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件 platforms 配置无效".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        if m.platforms.values().any(|e| e.rules.is_empty()) {
            return ParseOutcome::Finalized(self.make_error_snapshot(
                &parsed,
                None,
                "插件平台规则列表不能为空".to_string(),
                LocalizedMessage::new("plugin.error.invalidManifest"),
            ));
        }

        match m.kind {
            PluginKind::Client => {
                if m.extends_client_id.is_some() {
                    return ParseOutcome::Finalized(self.make_error_snapshot(
                        &parsed,
                        None,
                        "client 类型插件不得声明 extendsClientId".to_string(),
                        LocalizedMessage::new("plugin.error.invalidManifest"),
                    ));
                }
                let valid_summary = m
                    .protected_summary
                    .as_deref()
                    .is_some_and(|s| !s.is_empty() && s.chars().count() <= 300);
                if !valid_summary {
                    return ParseOutcome::Finalized(self.make_error_snapshot(
                        &parsed,
                        None,
                        "client 类型插件必须提供非空的 protectedSummary".to_string(),
                        LocalizedMessage::new("plugin.error.invalidManifest"),
                    ));
                }
            }
            PluginKind::Extension => {
                let valid_target = m
                    .extends_client_id
                    .as_deref()
                    .is_some_and(ClientPackValidation::is_valid_plugin_id);
                if !valid_target {
                    return ParseOutcome::Finalized(self.make_error_snapshot(
                        &parsed,
                        None,
                        "extension 类型插件必须声明合法的 extendsClientId".to_string(),
                        LocalizedMessage::new("plugin.error.invalidManifest"),
                    ));
                }
                if m.platforms.values().any(|e| e.uninstall.is_some()) {
                    return ParseOutcome::Finalized(self.make_error_snapshot(
                        &parsed,
                        None,
                        "extension 类型插件不得声明 uninstall 规则".to_string(),
                        LocalizedMessage::new("plugin.error.extensionUninstallNotAllowed"),
                    ));
                }
            }
        }

        ParseOutcome::ActiveCandidate(parsed)
    }

    // MARK: - Rule Expansion, Path Validation & SafetyGuard Filtering

    fn compile_rules(
        &self,
        entries: &[RawRuleEntry],
        include_in_uninstall: bool,
    ) -> Result<CompiledRulesResult, RuleCompileError> {
        let mut expanded_rules: Vec<RawDirectRule> = Vec::new();
        for entry in entries {
            match entry {
                RawRuleEntry::Direct(rule) => expanded_rules.push(rule.clone()),
                RawRuleEntry::Template(use_entry) => {
                    expanded_rules.extend(expand_template(use_entry)?);
                }
            }
        }

        let mut seen_rule_ids: HashSet<String> = HashSet::new();
        let mut valid_rules: Vec<ScanRule> = Vec::new();
        let mut dropped_rules: Vec<DroppedPluginRule> = Vec::new();
        let current_platform_key = self.platform.platform().as_str();

        for raw_rule in expanded_rules {
            if raw_rule.id.is_empty()
                || raw_rule.display_name.is_empty()
                || raw_rule.explanation.is_empty()
            {
                return Err(RuleCompileError {
                    reason: "扫描规则缺少必填字段（id / displayName / explanation）".to_string(),
                    message: LocalizedMessage::new("plugin.error.invalidManifest"),
                });
            }

            let raw_paths: Vec<String> = match (&raw_rule.path, &raw_rule.paths) {
                (Some(single), None) => vec![single.clone()],
                (None, Some(platform_paths)) => match platform_paths.get(current_platform_key) {
                    Some(matched) => matched.values(),
                    None => continue,
                },
                _ => {
                    return Err(RuleCompileError {
                        reason: format!("规则「{}」必须且只能声明 path 或 paths 之一", raw_rule.id),
                        message: LocalizedMessage::new("plugin.error.invalidManifest"),
                    });
                }
            };

            if !seen_rule_ids.insert(raw_rule.id.clone()) {
                dropped_rules.push(DroppedPluginRule {
                    rule_id: raw_rule.id.clone(),
                    path: raw_paths.first().cloned().unwrap_or_default(),
                    reason: format!("插件内存在重复规则 ID：{}", raw_rule.id),
                    reason_message: Some(LocalizedMessage::with_param(
                        "plugin.rule.dropped.duplicateId",
                        "ruleID",
                        LocalizedParam::String(raw_rule.id),
                    )),
                });
                continue;
            }

            let is_protected_flag = raw_rule.protected == Some(true);
            let (category, mode, recommendation) = if is_protected_flag {
                if let Some(cat) = raw_rule.category {
                    if cat != ScanCategory::ProtectedData {
                        return Err(RuleCompileError {
                            reason: format!(
                                "受保护规则「{}」的 category 必须为 protectedData",
                                raw_rule.id
                            ),
                            message: LocalizedMessage::new("plugin.error.invalidManifest"),
                        });
                    }
                }
                if let Some(m) = raw_rule.mode {
                    if m != ScanTargetMode::Directory {
                        return Err(RuleCompileError {
                            reason: format!(
                                "受保护规则「{}」的 mode 必须为 directory",
                                raw_rule.id
                            ),
                            message: LocalizedMessage::new("plugin.error.invalidManifest"),
                        });
                    }
                }
                if let Some(rec) = raw_rule.recommendation {
                    if rec != CleanupRecommendation::NotRecommended {
                        return Err(RuleCompileError {
                            reason: format!(
                                "受保护规则「{}」的 recommendation 必须为 notRecommended",
                                raw_rule.id
                            ),
                            message: LocalizedMessage::new("plugin.error.invalidManifest"),
                        });
                    }
                }
                (
                    ScanCategory::ProtectedData,
                    ScanTargetMode::Directory,
                    Some(CleanupRecommendation::NotRecommended),
                )
            } else {
                let (Some(declared_category), Some(declared_mode)) =
                    (raw_rule.category, raw_rule.mode)
                else {
                    return Err(RuleCompileError {
                        reason: format!(
                            "非受保护规则「{}」必须声明 category 与 mode",
                            raw_rule.id
                        ),
                        message: LocalizedMessage::new("plugin.error.invalidManifest"),
                    });
                };
                if declared_category == ScanCategory::ProtectedData {
                    if let Some(rec) = raw_rule.recommendation {
                        if rec != CleanupRecommendation::NotRecommended {
                            return Err(RuleCompileError {
                                reason: format!(
                                    "protectedData 规则「{}」的 recommendation 必须为 notRecommended",
                                    raw_rule.id
                                ),
                                message: LocalizedMessage::new("plugin.error.invalidManifest"),
                            });
                        }
                    }
                }
                (declared_category, declared_mode, raw_rule.recommendation)
            };

            let safety_profile = raw_rule
                .safety_profile
                .unwrap_or(RuleSafetyProfile::Standard);
            if !matches!(
                safety_profile,
                RuleSafetyProfile::Standard | RuleSafetyProfile::EphemeralWorkspace
            ) {
                return Err(RuleCompileError {
                    reason: format!("规则「{}」的 safetyProfile 配置无效", raw_rule.id),
                    message: LocalizedMessage::new("plugin.error.invalidManifest"),
                });
            }

            let any_markers = raw_rule.any_markers.clone().unwrap_or_default();
            if mode == ScanTargetMode::TaskWorkspaces {
                if any_markers.is_empty() {
                    return Err(RuleCompileError {
                        reason: format!(
                            "taskWorkspaces 规则「{}」必须声明非空 anyMarkers",
                            raw_rule.id
                        ),
                        message: LocalizedMessage::new("plugin.error.invalidManifest"),
                    });
                }
                if let Some(rec) = recommendation {
                    if rec != CleanupRecommendation::ReviewSuggested {
                        return Err(RuleCompileError {
                            reason: format!(
                                "taskWorkspaces 规则「{}」的 recommendation 必须为 reviewSuggested",
                                raw_rule.id
                            ),
                            message: LocalizedMessage::new("plugin.error.invalidManifest"),
                        });
                    }
                }
            }

            if safety_profile == RuleSafetyProfile::EphemeralWorkspace
                && (mode != ScanTargetMode::TaskWorkspaces
                    || any_markers.is_empty()
                    || recommendation
                        .is_some_and(|r| r != CleanupRecommendation::ReviewSuggested))
            {
                return Err(RuleCompileError {
                    reason: "ephemeralWorkspace 仅允许用于带 anyMarkers 的 taskWorkspaces 规则"
                        .to_string(),
                    message: LocalizedMessage::new("plugin.error.invalidManifest"),
                });
            }

            let effective_recommendation = if mode == ScanTargetMode::TaskWorkspaces
                && recommendation.is_none()
            {
                CleanupRecommendation::ReviewSuggested
            } else {
                recommendation.unwrap_or_else(|| category.default_recommendation())
            };

            let lock_files = raw_rule.lock_files.clone().unwrap_or_default();
            let markers_valid = any_markers.iter().all(|m| is_safe_single_file_name(m));
            let lock_files_valid = lock_files.iter().all(|l| is_safe_single_file_name(l));
            let worktree_valid = raw_rule
                .worktree_subpath
                .as_deref()
                .is_none_or(is_safe_worktree_subpath);
            if !markers_valid || !lock_files_valid || !worktree_valid {
                dropped_rules.push(DroppedPluginRule {
                    rule_id: raw_rule.id.clone(),
                    path: raw_paths.first().cloned().unwrap_or_default(),
                    reason: "规则包含不安全的任务工作区字段（anyMarkers / lockFiles / worktreeSubpath）"
                        .to_string(),
                    reason_message: Some(LocalizedMessage::with_param(
                        "plugin.rule.dropped.invalidWorkspaceField",
                        "ruleID",
                        LocalizedParam::String(raw_rule.id),
                    )),
                });
                continue;
            }

            for raw_path in raw_paths {
                let Some(resolved_path) = self.resolve_scan_rule_path(&raw_path) else {
                    dropped_rules.push(DroppedPluginRule {
                        rule_id: raw_rule.id.clone(),
                        path: raw_path.clone(),
                        reason: format!("规则路径不合法或不适用于当前平台：{raw_path}"),
                        reason_message: Some(LocalizedMessage::with_param(
                            "plugin.rule.dropped.invalidPath",
                            "path",
                            LocalizedParam::String(raw_path),
                        )),
                    });
                    continue;
                };

                let candidate = ScanRule {
                    id: raw_rule.id.clone(),
                    display_name: raw_rule.display_name.clone(),
                    path: resolved_path,
                    category,
                    mode,
                    recommendation: effective_recommendation,
                    explanation: raw_rule.explanation.clone(),
                    allowed_file_suffixes: raw_rule
                        .allowed_file_suffixes
                        .clone()
                        .unwrap_or_default(),
                    is_session_archive: raw_rule.is_session_archive,
                    safety_profile,
                    workspace_max_depth: raw_rule.workspace_max_depth.unwrap_or(2).clamp(1, 2),
                    exclude_dir_names: raw_rule.exclude_dir_names.clone().unwrap_or_default(),
                    skip_hidden_dirs: raw_rule.skip_hidden_dirs.unwrap_or(true),
                    any_markers: any_markers.clone(),
                    lock_files: lock_files.clone(),
                    worktree_subpath: raw_rule.worktree_subpath.clone(),
                    workspace_completion: None,
                    prompt_extraction: raw_rule.prompt_extraction.clone(),
                    session_metadata: raw_rule.session_metadata.clone(),
                    include_in_uninstall,
                    from_plugin: true,
                };

                let is_protected_rule = candidate.category == ScanCategory::ProtectedData
                    && candidate.recommendation == CleanupRecommendation::NotRecommended;
                if !is_protected_rule {
                    let resolved_url = candidate.resolve_path(self.safety_guard.home_directory());
                    let decision = self.safety_guard.validate_plugin_rule_target(
                        &resolved_url,
                        candidate.mode,
                        candidate.safety_profile,
                    );
                    if let SafetyDecision::Blocked { reason, localized } = decision {
                        dropped_rules.push(DroppedPluginRule {
                            rule_id: candidate.id,
                            path: raw_path,
                            reason,
                            reason_message: localized,
                        });
                        continue;
                    }
                }

                valid_rules.push(candidate);
            }
        }

        Ok(CompiledRulesResult {
            valid_rules,
            dropped_rules,
        })
    }

    fn resolve_scan_rule_path(&self, raw_path: &str) -> Option<String> {
        let (root, relative_path) = parse_placeholder_path(raw_path)?;
        if !is_allowed_scan_root(&root, self.platform.platform()) {
            return None;
        }
        if !is_safe_scan_relative_path(&relative_path, self.platform.platform()) {
            return None;
        }
        let placeholder = parse_path_placeholder(&root)?;
        let base = self.platform.resolve(placeholder)?;
        Some(PlatformPath::normalize_path(&base.join(&relative_path)))
    }

    fn load_png_data_url(&self, pack_dir: &Path, relative_path: &str) -> Option<String> {
        let data = self.store.read_whitelisted_file(
            pack_dir,
            relative_path,
            ClientPackValidation::MAX_ASSET_BYTES,
        )?;
        if !ClientPackValidation::is_valid_png(&data) {
            return None;
        }
        Some(format!("data:image/png;base64,{}", encode_base64(&data)))
    }

    fn load_locale_bundles(&self, pack_dir: &Path) -> BTreeMap<String, PluginLocaleBundle> {
        let mut result = BTreeMap::new();
        for (locale, rel_path) in [
            ("en", "i18n/en.json"),
            ("zh-CN", "i18n/zh-CN.json"),
            ("ja", "i18n/ja.json"),
        ] {
            let Some(data) = self.store.read_whitelisted_file(
                pack_dir,
                rel_path,
                ClientPackValidation::MAX_ASSET_BYTES,
            ) else {
                continue;
            };
            if let Ok(bundle) = serde_json::from_slice::<PluginLocaleBundle>(&data) {
                result.insert(locale.to_string(), bundle);
            }
        }
        result
    }

    fn make_active_snapshot(
        &self,
        pack: &ParsedPack,
        rule_count: usize,
        dropped_rules: Vec<DroppedPluginRule>,
        uninstall_active: bool,
        inventory_sources: Vec<DeclaredInventorySource>,
    ) -> InstalledPluginSnapshot {
        let m = &pack.manifest;
        InstalledPluginSnapshot {
            id: m.id.clone(),
            kind: m.kind,
            extends_client_id: m.extends_client_id.clone(),
            version: m.version.clone(),
            name: m.name.clone(),
            author: m.author.clone(),
            homepage: sanitized_homepage(m.homepage.as_deref()),
            description: m.description.clone(),
            enabled: pack.enabled,
            status: PluginLoadStatus::Active,
            trust_tier: pack.effective_trust_tier,
            tampered: pack.tampered,
            rule_count,
            dropped_rules,
            has_uninstall: pack.has_uninstall,
            uninstall_active,
            accent_color: m.accent_color.clone(),
            logo_data_url: pack.logo_data_url.clone(),
            logo_light_data_url: pack.logo_light_data_url.clone(),
            logo_dark_data_url: pack.logo_dark_data_url.clone(),
            locales: pack.locales.clone(),
            inventory_sources,
            error_reason: None,
            error_message: None,
        }
    }

    fn make_error_snapshot(
        &self,
        pack: &ParsedPack,
        override_id: Option<String>,
        reason: String,
        message: LocalizedMessage,
    ) -> InstalledPluginSnapshot {
        let m = &pack.manifest;
        InstalledPluginSnapshot {
            id: override_id.unwrap_or_else(|| m.id.clone()),
            kind: m.kind,
            extends_client_id: m.extends_client_id.clone(),
            version: m.version.clone(),
            name: m.name.clone(),
            author: m.author.clone(),
            homepage: sanitized_homepage(m.homepage.as_deref()),
            description: m.description.clone(),
            enabled: pack.enabled,
            status: PluginLoadStatus::Error,
            trust_tier: pack.effective_trust_tier,
            tampered: pack.tampered,
            rule_count: 0,
            dropped_rules: Vec::new(),
            has_uninstall: pack.has_uninstall,
            uninstall_active: false,
            accent_color: m
                .accent_color
                .as_deref()
                .filter(|c| ClientPackValidation::is_valid_hex_color(c))
                .map(ToString::to_string),
            logo_data_url: pack.logo_data_url.clone(),
            logo_light_data_url: pack.logo_light_data_url.clone(),
            logo_dark_data_url: pack.logo_dark_data_url.clone(),
            locales: pack.locales.clone(),
            inventory_sources: Vec::new(),
            error_reason: Some(reason),
            error_message: Some(message),
        }
    }

    fn additional_repo_worktree_paths(&self, paths: &[String], existing: &[String]) -> Vec<String> {
        let ci = self.platform.paths_are_case_insensitive();
        let key = |p: &str| if ci { p.to_lowercase() } else { p.to_string() };
        let mut seen: HashSet<String> = existing.iter().map(|p| key(p)).collect();
        paths
            .iter()
            .filter(|p| seen.insert(key(p)))
            .cloned()
            .collect()
    }
}

// MARK: - Internal Helpers & Validation

enum ParseOutcome {
    Finalized(InstalledPluginSnapshot),
    ActiveCandidate(ParsedPack),
}

struct ParsedPack {
    manifest: RawPluginManifest,
    enabled: bool,
    effective_trust_tier: PluginTrustTier,
    tampered: bool,
    has_uninstall: bool,
    logo_data_url: Option<String>,
    logo_light_data_url: Option<String>,
    logo_dark_data_url: Option<String>,
    locales: BTreeMap<String, PluginLocaleBundle>,
}

struct CompiledRulesResult {
    valid_rules: Vec<ScanRule>,
    dropped_rules: Vec<DroppedPluginRule>,
}

struct RuleCompileError {
    reason: String,
    message: LocalizedMessage,
}

fn expand_template(entry: &RawTemplateUse) -> Result<Vec<RawDirectRule>, RuleCompileError> {
    if entry.use_name != "electronCache" {
        return Err(RuleCompileError {
            reason: format!("不支持的规则模板：{}", entry.use_name),
            message: LocalizedMessage::new("plugin.error.invalidManifest"),
        });
    }

    for k in entry.with.keys() {
        if !matches!(k.as_str(), "prefix" | "root" | "includeCachedData") {
            return Err(RuleCompileError {
                reason: "electronCache 模板包含未知参数".to_string(),
                message: LocalizedMessage::new("plugin.error.invalidManifest"),
            });
        }
    }

    let (Some(RawTemplateArgument::String(prefix)), Some(RawTemplateArgument::String(root))) =
        (entry.with.get("prefix"), entry.with.get("root"))
    else {
        return Err(RuleCompileError {
            reason: "electronCache 模板必须提供字符串类型的 prefix 与 root 参数".to_string(),
            message: LocalizedMessage::new("plugin.error.invalidManifest"),
        });
    };
    if prefix.is_empty() || root.is_empty() {
        return Err(RuleCompileError {
            reason: "electronCache 模板必须提供字符串类型的 prefix 与 root 参数".to_string(),
            message: LocalizedMessage::new("plugin.error.invalidManifest"),
        });
    }

    let include_cached_data = match entry.with.get("includeCachedData") {
        Some(RawTemplateArgument::Bool(flag)) => *flag,
        Some(_) => {
            return Err(RuleCompileError {
                reason: "electronCache 模板参数 includeCachedData 必须为布尔值".to_string(),
                message: LocalizedMessage::new("plugin.error.invalidManifest"),
            });
        }
        None => false,
    };

    let mut rules = vec![
        RawDirectRule::electron(
            format!("{prefix}-cache"),
            "应用网络缓存 (Cache)",
            format!("{root}/Cache"),
            ScanCategory::Cache,
            "应用静态资源与网络缓存，清理后按需自动重建，不影响登录。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-code-cache"),
            "脚本编译缓存 (Code Cache)",
            format!("{root}/Code Cache"),
            ScanCategory::Cache,
            "JS/WASM 编译缓存，下次启动时自动重建。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-gpu-cache"),
            "GPU 渲染缓存",
            format!("{root}/GPUCache"),
            ScanCategory::Cache,
            "图形渲染管线缓存，重启自动重建。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-gpu-persistent-cache"),
            "GPU 持久缓存",
            format!("{root}/GPUPersistentCache"),
            ScanCategory::Cache,
            "持久化图形渲染缓存，清理后按需重建。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-shader-cache"),
            "着色器缓存 (GrShaderCache)",
            format!("{root}/GrShaderCache"),
            ScanCategory::Cache,
            "Skia 图形着色器编译缓存，清理后按需重建。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-graphite-dawn-cache"),
            "Graphite Dawn 缓存",
            format!("{root}/GraphiteDawnCache"),
            ScanCategory::Cache,
            "图形引擎着色器缓存，清理后按需重建。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-dawn-graphite"),
            "Dawn Graphite 缓存",
            format!("{root}/DawnGraphiteCache"),
            ScanCategory::Cache,
            "图形后端着色器缓存，清理后按需重建。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-dawn-webgpu"),
            "Dawn WebGPU 缓存",
            format!("{root}/DawnWebGPUCache"),
            ScanCategory::Cache,
            "WebGPU 图形缓存，清理后按需重建。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-crashpad"),
            "崩溃转储日志 (Crashpad)",
            format!("{root}/Crashpad"),
            ScanCategory::Logs,
            "应用异常退出时生成的崩溃诊断日志。",
        ),
        RawDirectRule::electron(
            format!("{prefix}-app-logs"),
            "应用运行日志",
            format!("{root}/logs"),
            ScanCategory::Logs,
            "按日期归档的客户端运行日志，清理不影响业务数据。",
        ),
    ];

    if include_cached_data {
        rules.push(RawDirectRule::electron(
            format!("{prefix}-cached-data"),
            "字节码缓存 (CachedData)",
            format!("{root}/CachedData"),
            ScanCategory::Cache,
            "V8 字节码与内置脚本缓存，体积常较大，启动后自动重建。",
        ));
        rules.push(RawDirectRule::electron(
            format!("{prefix}-cached-vsix"),
            "扩展安装包缓存 (CachedExtensionVSIXs)",
            format!("{root}/CachedExtensionVSIXs"),
            ScanCategory::Temporary,
            "插件安装/更新后遗留的 VSIX 压缩包，不影响已安装扩展。",
        ));
    }

    Ok(rules)
}

fn is_allowed_scan_root(root: &str, platform: PlatformKind) -> bool {
    match platform {
        PlatformKind::Macos => matches!(root, "home" | "appSupport" | "caches" | "logs" | "tmp"),
        PlatformKind::Windows => matches!(root, "home" | "appData" | "localAppData" | "tmp"),
        PlatformKind::Linux => matches!(root, "home" | "xdgConfig" | "xdgCache" | "xdgData" | "tmp"),
    }
}

fn is_non_empty_uninstall_object(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    ["apps", "packages", "binaries", "residues", "dataRoots"]
        .iter()
        .any(|section| obj.get(*section).and_then(Value::as_array).is_some_and(|a| !a.is_empty()))
}

fn is_valid_https_url(raw: &str) -> bool {
    if !raw.starts_with("https://") || raw.len() <= "https://".len() {
        return false;
    }
    if raw.bytes().any(|b| b <= 0x20 || b == 0x7F) {
        return false;
    }
    !raw.chars().any(char::is_whitespace)
}

fn sanitized_homepage(raw: Option<&str>) -> Option<String> {
    raw.filter(|s| is_valid_https_url(s)).map(ToString::to_string)
}

fn is_safe_single_file_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." {
        return false;
    }
    !name
        .bytes()
        .any(|b| b < 0x20 || b == 0x7F || b == b'/' || b == b'\\')
}

fn is_valid_repo_worktree_path(path: &str) -> bool {
    let len = path.len();
    if !(3..=120).contains(&len) {
        return false;
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() < 2 {
        return false;
    }
    let first = segments[0];
    if !first.starts_with('.') || !first.bytes().skip(1).any(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    for segment in segments {
        if segment.is_empty()
            || segment.ends_with('.')
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            return false;
        }
        let lower = segment.to_lowercase();
        if matches!(lower.as_str(), ".git" | ".worktrees" | ".git-worktrees") {
            return false;
        }
        let stem = lower.split('.').next().unwrap_or("");
        if matches!(stem, "con" | "prn" | "aux" | "nul") {
            return false;
        }
        let numbered_device = stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()
            && (stem.starts_with("com") || stem.starts_with("lpt"));
        if numbered_device {
            return false;
        }
    }
    true
}

fn is_valid_temp_signature(sig: &TempSignatureMatcher) -> bool {
    fn is_valid_part(value: &str, min_len: usize, max_len: usize) -> bool {
        let count = value.chars().count();
        if count < min_len || count > max_len || value == "." || value == ".." {
            return false;
        }
        !value
            .bytes()
            .any(|b| b < 0x20 || b == 0x7F || b == b'/' || b == b'\\')
    }

    match sig {
        TempSignatureMatcher::Exact(expected) => is_valid_part(expected, 2, 80),
        TempSignatureMatcher::Prefix(prefix) => is_valid_part(prefix, 3, 80),
        TempSignatureMatcher::PrefixAndSuffix(prefix, suffix) => {
            is_valid_part(prefix, 3, 80) && is_valid_part(suffix, 2, 40)
        }
    }
}

fn is_safe_worktree_subpath(subpath: &str) -> bool {
    if subpath == "." || subpath == "*" {
        return true;
    }
    if subpath.is_empty() || subpath.starts_with('/') || subpath.ends_with('/') {
        return false;
    }
    if subpath.bytes().any(|b| b < 0x20 || b == 0x7F || b == b'\\') {
        return false;
    }
    let segments: Vec<&str> = subpath.split('/').collect();
    if segments.is_empty() {
        return false;
    }
    let last_idx = segments.len() - 1;
    for (idx, seg) in segments.into_iter().enumerate() {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
        if seg.contains('*') && !(seg == "*" && idx == last_idx) {
            return false;
        }
    }
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
}

fn parse_semver(raw: &str) -> Option<SemVer> {
    let parts: Vec<&str> = raw.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let mut nums = [0u64; 3];
    for (i, part) in parts.into_iter().enumerate() {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        nums[i] = part.parse::<u64>().ok()?;
    }
    Some(SemVer {
        major: nums[0],
        minor: nums[1],
        patch: nums[2],
    })
}

fn is_safe_scan_relative_path(relative_path: &str, platform: PlatformKind) -> bool {
    if relative_path.is_empty() {
        return false;
    }
    let components: Vec<&str> = relative_path.split('/').collect();
    if components.is_empty() {
        return false;
    }
    let mut wildcard_count = 0usize;
    for component in components {
        if component.is_empty() || component == "." || component == ".." {
            return false;
        }
        if component
            .bytes()
            .any(|b| b < 0x20 || matches!(b, b'~' | b'\\' | b'{' | b'}' | b':'))
        {
            return false;
        }
        let check_part = if component.contains('*') {
            if !component.ends_with('*') || component.bytes().filter(|&b| b == b'*').count() != 1 {
                return false;
            }
            wildcard_count += 1;
            if wildcard_count > 1 {
                return false;
            }
            let prefix = &component[..component.len() - 1];
            if prefix.chars().count() < 3 || prefix.starts_with('.') {
                return false;
            }
            prefix
        } else {
            component
        };

        if platform == PlatformKind::Windows {
            if check_part.ends_with(' ') || check_part.ends_with('.') {
                return false;
            }
            if check_part
                .bytes()
                .any(|b| matches!(b, b'*' | b'?' | b'<' | b'>' | b'|' | b'"'))
            {
                return false;
            }
        }
    }
    true
}

const INVENTORY_BLOCKED_FILENAMES: &[&str] = &[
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
const INVENTORY_BLOCKED_PREFIXES: &[&str] = &[".env.", "auth.json."];
const INVENTORY_BLOCKED_EXTENSIONS: &[&str] = &[
    ".db",
    ".sqlite",
    ".sqlite3",
    ".db-wal",
    ".db-shm",
    ".db-journal",
    ".env",
];

fn is_valid_inventory(inventory: &HashMap<String, Vec<DeclaredInventorySource>>) -> bool {
    for (platform_key, sources) in inventory {
        let Some(entry_platform) = parse_platform_kind(platform_key) else {
            return false;
        };
        if sources.len() > 16 {
            return false;
        }
        if !sources
            .iter()
            .all(|s| is_valid_inventory_source(s, entry_platform))
        {
            return false;
        }
    }
    true
}

fn parse_platform_kind(raw: &str) -> Option<PlatformKind> {
    match raw {
        "macos" => Some(PlatformKind::Macos),
        "windows" => Some(PlatformKind::Windows),
        "linux" => Some(PlatformKind::Linux),
        _ => None,
    }
}

fn is_valid_inventory_source(source: &DeclaredInventorySource, platform: PlatformKind) -> bool {
    let path_len = source.path.chars().count();
    if !(4..=260).contains(&path_len) {
        return false;
    }
    let Some((root, relative_path)) = parse_placeholder_path(&source.path) else {
        return false;
    };
    if !is_allowed_scan_root(&root, platform)
        || relative_path.contains('*')
        || !is_safe_scan_relative_path(&relative_path, platform)
    {
        return false;
    }
    let last_component = relative_path
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_lowercase();

    match source.kind {
        InventorySourceKind::SkillsRoot => {
            source.format.is_none() && source.servers.is_none() && last_component == "skills"
        }
        InventorySourceKind::McpConfig => {
            let (Some(format), Some(servers)) = (source.format, source.servers.as_ref()) else {
                return false;
            };
            if !(1..=8).contains(&servers.len())
                || !servers.iter().all(|s| is_valid_mcp_servers_path(s))
                || is_blocked_mcp_config_filename(&last_component)
            {
                return false;
            }
            match format {
                McpConfigFormat::Json => last_component.ends_with(".json"),
                McpConfigFormat::Jsonc => {
                    last_component.ends_with(".json") || last_component.ends_with(".jsonc")
                }
                McpConfigFormat::Toml => last_component.ends_with(".toml"),
            }
        }
    }
}

fn is_blocked_mcp_config_filename(lower: &str) -> bool {
    INVENTORY_BLOCKED_FILENAMES.contains(&lower)
        || INVENTORY_BLOCKED_PREFIXES
            .iter()
            .any(|p| lower.starts_with(p))
        || INVENTORY_BLOCKED_EXTENSIONS
            .iter()
            .any(|ext| lower.ends_with(ext))
}

fn is_valid_mcp_servers_path(expr: &str) -> bool {
    let is_id_byte = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    let mut segments = expr.split('.');
    let Some(first) = segments.next() else {
        return false;
    };
    if first.is_empty() || !first.bytes().all(is_id_byte) {
        return false;
    }
    let mut wildcard_count = 0usize;
    for seg in segments {
        if seg == "*" {
            wildcard_count += 1;
            if wildcard_count > 1 {
                return false;
            }
        } else if seg.is_empty() || !seg.bytes().all(is_id_byte) {
            return false;
        }
    }
    true
}

// MARK: - Raw Manifest Deserialization

struct RawPluginManifest {
    schema_version: String,
    id: String,
    kind: PluginKind,
    extends_client_id: Option<String>,
    version: String,
    min_core_version: String,
    name: String,
    author: Option<String>,
    homepage: Option<String>,
    description: String,
    protected_summary: Option<String>,
    symbol_name: Option<String>,
    accent_color: Option<String>,
    temp_signatures: Option<Vec<TempSignatureMatcher>>,
    repo_worktree_paths: Vec<String>,
    project_space_hints: Vec<ProjectSpaceHint>,
    has_project_space_hints: bool,
    temp_lock_markers: Vec<String>,
    has_temp_lock_markers: bool,
    has_shared_temp_lock_markers: bool,
    has_client_data_protection: bool,
    has_session_index_adapter: bool,
    has_encoded_project_name_markers: bool,
    inventory: Option<HashMap<String, Vec<DeclaredInventorySource>>>,
    platforms: HashMap<String, RawPlatformEntry>,
}

struct RawPlatformEntry {
    rules: Vec<RawRuleEntry>,
    uninstall: Option<Value>,
}

enum RawRuleEntry {
    Template(RawTemplateUse),
    Direct(RawDirectRule),
}

#[derive(Deserialize)]
struct RawTemplateUse {
    #[serde(rename = "use")]
    use_name: String,
    with: HashMap<String, RawTemplateArgument>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawTemplateArgument {
    Bool(bool),
    String(String),
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
enum RawRulePathValue {
    Single(String),
    Multiple(Vec<String>),
}

impl RawRulePathValue {
    fn values(&self) -> Vec<String> {
        match self {
            Self::Single(s) => vec![s.clone()],
            Self::Multiple(v) => v.clone(),
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDirectRule {
    id: String,
    display_name: String,
    explanation: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    paths: Option<HashMap<String, RawRulePathValue>>,
    #[serde(default)]
    protected: Option<bool>,
    #[serde(default)]
    category: Option<ScanCategory>,
    #[serde(default)]
    mode: Option<ScanTargetMode>,
    #[serde(default)]
    recommendation: Option<CleanupRecommendation>,
    #[serde(default)]
    allowed_file_suffixes: Option<Vec<String>>,
    #[serde(default)]
    is_session_archive: Option<bool>,
    #[serde(default)]
    safety_profile: Option<RuleSafetyProfile>,
    #[serde(default)]
    workspace_max_depth: Option<usize>,
    #[serde(default)]
    exclude_dir_names: Option<Vec<String>>,
    #[serde(default)]
    skip_hidden_dirs: Option<bool>,
    #[serde(default)]
    any_markers: Option<Vec<String>>,
    #[serde(default)]
    lock_files: Option<Vec<String>>,
    #[serde(default)]
    worktree_subpath: Option<String>,
    #[serde(default)]
    prompt_extraction: Option<PromptExtractionRule>,
    #[serde(default)]
    session_metadata: Option<SessionMetadataRule>,
}

impl RawDirectRule {
    fn electron(
        id: String,
        display_name: &str,
        path: String,
        category: ScanCategory,
        explanation: &str,
    ) -> Self {
        Self {
            id,
            display_name: display_name.to_string(),
            explanation: explanation.to_string(),
            path: Some(path),
            paths: None,
            protected: None,
            category: Some(category),
            mode: Some(ScanTargetMode::Directory),
            recommendation: None,
            allowed_file_suffixes: None,
            is_session_archive: None,
            safety_profile: None,
            workspace_max_depth: None,
            exclude_dir_names: None,
            skip_hidden_dirs: None,
            any_markers: None,
            lock_files: None,
            worktree_subpath: None,
            prompt_extraction: None,
            session_metadata: None,
        }
    }
}

fn parse_raw_plugin_manifest(data: &[u8]) -> Result<RawPluginManifest, String> {
    let root: Value = serde_json::from_slice(data).map_err(|e| e.to_string())?;
    let obj = root
        .as_object()
        .ok_or_else(|| "manifest root must be a JSON object".to_string())?;

    let req_str = |k: &str| -> Result<String, String> {
        obj.get(k)
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .ok_or_else(|| format!("missing or non-string field '{k}'"))
    };
    let opt_str = |k: &str| -> Result<Option<String>, String> {
        match obj.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(format!("field '{k}' must be a string")),
        }
    };

    let schema_version = req_str("schemaVersion")?;
    let id = req_str("id")?;
    let kind: PluginKind = serde_json::from_value(
        obj.get("kind")
            .cloned()
            .ok_or_else(|| "missing field 'kind'".to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let extends_client_id = opt_str("extendsClientId")?;
    let version = req_str("version")?;
    let min_core_version = req_str("minCoreVersion")?;
    let name = req_str("name")?;
    let author = opt_str("author")?;
    let homepage = opt_str("homepage")?;
    let description = req_str("description")?;
    let protected_summary = opt_str("protectedSummary")?;
    let symbol_name = opt_str("symbolName")?;
    let accent_color = opt_str("accentColor")?;

    let temp_signatures = match obj.get("tempSignatures") {
        None | Some(Value::Null) => None,
        Some(v) => Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?),
    };

    let repo_worktree_paths = match obj.get("repoWorktreePaths") {
        None => Vec::new(),
        Some(v) => serde_json::from_value(v.clone()).map_err(|e| e.to_string())?,
    };

    let has_project_space_hints = obj.contains_key("projectSpaceHints");
    let project_space_hints = if has_project_space_hints {
        serde_json::from_value(obj["projectSpaceHints"].clone()).map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };

    let has_temp_lock_markers = obj.contains_key("tempLockMarkers");
    let temp_lock_markers = if has_temp_lock_markers {
        serde_json::from_value(obj["tempLockMarkers"].clone()).map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };

    let has_shared_temp_lock_markers = obj.contains_key("sharedTempLockMarkers");
    let has_client_data_protection = obj.contains_key("clientDataProtection");
    let has_session_index_adapter = obj.contains_key("sessionIndexAdapter");
    let has_encoded_project_name_markers = obj.contains_key("encodedProjectNameMarkers");

    let inventory = if obj.contains_key("inventory") {
        Some(serde_json::from_value(obj["inventory"].clone()).map_err(|e| e.to_string())?)
    } else {
        None
    };

    let platforms_val = obj
        .get("platforms")
        .and_then(Value::as_object)
        .ok_or_else(|| "missing or invalid 'platforms' object".to_string())?;
    let mut platforms = HashMap::with_capacity(platforms_val.len());
    for (platform_key, entry_val) in platforms_val {
        let entry_obj = entry_val
            .as_object()
            .ok_or_else(|| format!("platform '{platform_key}' must be an object"))?;
        let rules_arr = entry_obj
            .get("rules")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("platform '{platform_key}' missing 'rules' array"))?;
        let mut rules = Vec::with_capacity(rules_arr.len());
        for raw_rule_val in rules_arr {
            rules.push(parse_raw_rule_entry(raw_rule_val)?);
        }
        let uninstall = match entry_obj.get("uninstall") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.clone()),
        };
        platforms.insert(platform_key.clone(), RawPlatformEntry { rules, uninstall });
    }

    Ok(RawPluginManifest {
        schema_version,
        id,
        kind,
        extends_client_id,
        version,
        min_core_version,
        name,
        author,
        homepage,
        description,
        protected_summary,
        symbol_name,
        accent_color,
        temp_signatures,
        repo_worktree_paths,
        project_space_hints,
        has_project_space_hints,
        temp_lock_markers,
        has_temp_lock_markers,
        has_shared_temp_lock_markers,
        has_client_data_protection,
        has_session_index_adapter,
        has_encoded_project_name_markers,
        inventory,
        platforms,
    })
}

fn parse_raw_rule_entry(value: &Value) -> Result<RawRuleEntry, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "rule entry must be a JSON object".to_string())?;
    if obj.contains_key("workspaceCompletion") {
        return Err("Task workspace completion markers require a built-in client".to_string());
    }
    if obj.contains_key("sessionMetadata")
        && (obj.contains_key("use") || obj["sessionMetadata"].is_null())
    {
        return Err("Session metadata must be an object on a direct rule".to_string());
    }
    if obj.contains_key("use") {
        let tmpl: RawTemplateUse =
            serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
        Ok(RawRuleEntry::Template(tmpl))
    } else {
        let direct: RawDirectRule =
            serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
        Ok(RawRuleEntry::Direct(direct))
    }
}
