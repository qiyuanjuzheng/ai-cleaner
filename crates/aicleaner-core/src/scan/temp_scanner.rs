use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::models::{
    CleanableItem, CleanupRecommendation, LocalizedMessage, LocalizedParam, ScanCategory,
};
use crate::platform::{
    FileKind, FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath, Principal,
};
use crate::rules::{AIClientProfile, BuiltInClientRules, ProfileKind, TempSignatureMatcher};
use crate::safety::{SafetyGuard, TempLockPolicy};
use crate::scan::report::ClientScanSummary;
use crate::scan::sizer::{DirectorySizer, InspectOptions, PathInspectionResult};
use crate::storage::ExcludedItemMatcher;

const IGNORED_SYSTEM_TEMP_PREFIXES: &[&str] = &["com.apple.launchd.", "powerlog"];

/// `/tmp`（`/private/tmp`）与系统用户临时目录的分层扫描结果（1:1 port of Swift `TempDirectoryScanResult`）
#[derive(Debug, Clone, Default)]
pub struct TempDirectoryScanResult {
    pub built_in_client_items: HashMap<String, Vec<CleanableItem>>,
    pub other_ai_temp_summary: Option<ClientScanSummary>,
    pub unattributed_temp_summary: Option<ClientScanSummary>,
    pub skipped_protected_count: usize,
}

#[derive(Debug, Clone)]
struct CompiledSignature {
    client_id: String,
    matcher: TempSignatureMatcher,
    is_fallback: bool,
    rank: (u8, usize),
}

pub type OwnerResolverFn = Arc<dyn Fn(&Path) -> Option<Principal> + Send + Sync>;

/// 分层系统临时目录扫描器（1:1 port of Swift `TempDirectoryScanner`）
#[derive(Clone)]
pub struct TempDirectoryScanner {
    platform: Arc<dyn PlatformAdapter>,
    safety_guard: SafetyGuard,
    sizer: DirectorySizer,
    cooldown_hours: i64,
    current_principal: Principal,
    active_temp_directory_path: Option<String>,
    owner_resolver: Option<OwnerResolverFn>,
}

impl TempDirectoryScanner {
    pub const OTHER_AI_TEMP_CLIENT_ID: &'static str = "other-ai-temp";
    pub const UNATTRIBUTED_TEMP_CLIENT_ID: &'static str = "system-tmp-unattributed";

    pub fn other_ai_temp_profile() -> AIClientProfile {
        AIClientProfile {
            id: Self::OTHER_AI_TEMP_CLIENT_ID.to_string(),
            name: "其他 AI 临时文件（/tmp）".to_string(),
            symbol_name: "clock.arrow.circlepath".to_string(),
            accent_token: "tempAI".to_string(),
            description: "位于系统临时目录、具备明确 AI 工具或 Agent 特征但未单独建组的临时文件与目录"
                .to_string(),
            protected_summary: "已跳过其他用户条目、Socket/FIFO/符号链接、活跃锁文件与当前运行环境 TMPDIR。"
                .to_string(),
            rules: Vec::new(),
            temp_signatures: Vec::new(),
            kind: ProfileKind::OtherAITemp,
            repo_worktree_paths: Vec::new(),
            project_space_hints: Vec::new(),
            temp_lock_markers: Vec::new(),
            session_index_adapter: None,
        }
    }

    pub fn unattributed_temp_profile() -> AIClientProfile {
        AIClientProfile {
            id: Self::UNATTRIBUTED_TEMP_CLIENT_ID.to_string(),
            name: "/tmp 未归属临时项".to_string(),
            symbol_name: "folder.badge.questionmark".to_string(),
            accent_token: "tempUnattributed".to_string(),
            description: "位于 /private/tmp 且归属当前用户、无法自动确认是否由 AI 工具生成的临时文件与目录（仅支持逐条手动勾选）"
                .to_string(),
            protected_summary: "仅展示当前用户非空普通文件/目录，已跳过隐藏缓存、Socket/FIFO/符号链接、活跃锁与凭据；所有批量勾选操作均跳过本组。"
                .to_string(),
            rules: Vec::new(),
            temp_signatures: Vec::new(),
            kind: ProfileKind::UnattributedTemp,
            repo_worktree_paths: Vec::new(),
            project_space_hints: Vec::new(),
            temp_lock_markers: Vec::new(),
            session_index_adapter: None,
        }
    }

    pub fn resolve_active_temp_env(platform: &dyn PlatformAdapter) -> Option<String> {
        if platform.platform() == PlatformKind::Windows {
            for key in ["TEMP", "TMP", "TMPDIR"] {
                if let Some(val) = platform.environment_variable(key) {
                    if !val.trim().is_empty() {
                        return Some(val);
                    }
                }
            }
            None
        } else {
            platform
                .environment_variable("TMPDIR")
                .filter(|v| !v.trim().is_empty())
        }
    }

    pub fn new(safety_guard: SafetyGuard) -> Self {
        let platform = safety_guard.platform_arc();
        let current_principal = platform.current_principal();
        let active_temp = Self::resolve_active_temp_env(platform.as_ref());
        let sizer = DirectorySizer::new(Arc::clone(&platform));
        Self {
            platform,
            safety_guard,
            sizer,
            cooldown_hours: 24,
            current_principal,
            active_temp_directory_path: active_temp,
            owner_resolver: None,
        }
    }

    pub fn with_cooldown_hours(mut self, hours: i64) -> Self {
        self.cooldown_hours = hours.max(1);
        self
    }

    pub fn with_active_temp_path(mut self, path: Option<String>) -> Self {
        self.active_temp_directory_path = path;
        self
    }

    pub fn with_current_principal(mut self, principal: Principal) -> Self {
        self.current_principal = principal;
        self
    }

    pub fn with_owner_resolver(mut self, resolver: OwnerResolverFn) -> Self {
        self.owner_resolver = Some(resolver);
        self
    }

    pub fn classify_ai_entry(
        file_name: &str,
        profiles: Option<&[AIClientProfile]>,
    ) -> Option<String> {
        let compiled = Self::compile_signatures(
            profiles.unwrap_or_else(|| BuiltInClientRules::all_macos_profiles()),
        );
        Self::classify_with_compiled(file_name, &compiled)
    }

    fn other_ai_fallback_matchers() -> [TempSignatureMatcher; 3] {
        [
            TempSignatureMatcher::Prefix("magpie-".to_string()),
            TempSignatureMatcher::Prefix("cline-".to_string()),
            TempSignatureMatcher::Prefix("roo-code-".to_string()),
        ]
    }

    fn compile_signatures(profiles: &[AIClientProfile]) -> Vec<CompiledSignature> {
        let mut entries: Vec<(usize, CompiledSignature)> = Vec::new();
        let mut next_index = 0usize;

        for profile in profiles {
            for matcher in &profile.temp_signatures {
                entries.push((
                    next_index,
                    CompiledSignature {
                        client_id: profile.id.clone(),
                        matcher: matcher.clone(),
                        is_fallback: false,
                        rank: matcher.specificity_rank(),
                    },
                ));
                next_index += 1;
            }
        }
        for matcher in Self::other_ai_fallback_matchers() {
            entries.push((
                next_index,
                CompiledSignature {
                    client_id: Self::OTHER_AI_TEMP_CLIENT_ID.to_string(),
                    rank: matcher.specificity_rank(),
                    matcher,
                    is_fallback: true,
                },
            ));
            next_index += 1;
        }

        entries.sort_by(|(idx_a, a), (idx_b, b)| {
            a.is_fallback
                .cmp(&b.is_fallback)
                .then_with(|| b.rank.cmp(&a.rank))
                .then_with(|| idx_a.cmp(idx_b))
        });

        entries.into_iter().map(|(_, s)| s).collect()
    }

    fn classify_with_compiled(
        file_name: &str,
        compiled: &[CompiledSignature],
    ) -> Option<String> {
        let lower = file_name.to_lowercase();
        compiled
            .iter()
            .find(|sig| sig.matcher.matches(&lower))
            .map(|sig| sig.client_id.clone())
    }

    /// 执行系统临时目录的分层只读扫描。
    #[allow(clippy::too_many_arguments)]
    pub fn scan(
        &self,
        system_temp_root: Option<&Path>,
        user_temp_root: Option<&Path>,
        built_in_profiles: &[AIClientProfile],
        reference_now: FileTimestamp,
        excluded_matcher: &ExcludedItemMatcher,
        is_cancelled: &dyn Fn() -> bool,
    ) -> TempDirectoryScanResult {
        if system_temp_root.is_none() && user_temp_root.is_none() {
            return TempDirectoryScanResult::default();
        }

        let profile_by_id: HashMap<&str, &AIClientProfile> = built_in_profiles
            .iter()
            .map(|p| (p.id.as_str(), p))
            .collect();
        let compiled_signatures = Self::compile_signatures(built_in_profiles);
        let default_lock_policy =
            TempLockPolicy::new(self.platform.platform(), self.cooldown_hours, &[]);
        let mut client_lock_policies: HashMap<&str, TempLockPolicy> = HashMap::new();
        for profile in built_in_profiles {
            if !profile.temp_lock_markers.is_empty() {
                let marker_refs: Vec<&str> = profile
                    .temp_lock_markers
                    .iter()
                    .map(String::as_str)
                    .collect();
                client_lock_policies.insert(
                    profile.id.as_str(),
                    TempLockPolicy::new(
                        self.platform.platform(),
                        self.cooldown_hours,
                        &marker_refs,
                    ),
                );
            }
        }

        let cooldown_cutoff = reference_now.adding_secs(-self.cooldown_hours * 3600);
        let active_temp_canonical = self
            .active_temp_directory_path
            .as_deref()
            .and_then(|raw| self.canonical_optional_dir_path(raw));
        let self_protected_paths = self.current_process_protected_paths();

        let canonical_system_root = system_temp_root.and_then(|p| self.canonical_existing_dir(p));
        let mut canonical_user_root = user_temp_root.and_then(|p| self.canonical_existing_dir(p));
        if let (Some(ref sys), Some(ref usr)) = (&canonical_system_root, &canonical_user_root) {
            let sys_key = PlatformPath::comparison_key(
                &PlatformPath::normalize_path(sys),
                self.platform.paths_are_case_insensitive(),
            );
            let usr_key = PlatformPath::comparison_key(
                &PlatformPath::normalize_path(usr),
                self.platform.paths_are_case_insensitive(),
            );
            if sys_key == usr_key {
                canonical_user_root = None;
            }
        }

        let mut built_in_items: HashMap<String, Vec<CleanableItem>> = HashMap::new();
        let mut other_ai_items: Vec<CleanableItem> = Vec::new();
        let mut unattributed_items: Vec<CleanableItem> = Vec::new();
        let mut claimed_canonical_paths: HashSet<String> = HashSet::new();
        let mut skipped_protected_count: usize = 0;

        let other_profile = Self::other_ai_temp_profile();
        let unattributed_profile = Self::unattributed_temp_profile();

        // 第一层扫描（systemTempRoot + userTempRoot 中的高置信度 AI 临时项）
        let mut layer1_roots: Vec<(&Path, bool)> = Vec::new();
        if let Some(ref sys) = canonical_system_root {
            layer1_roots.push((sys.as_path(), true));
        }
        if let Some(ref usr) = canonical_user_root {
            layer1_roots.push((usr.as_path(), false));
        }

        for (root_path, is_system_temp) in layer1_roots {
            if is_cancelled() {
                break;
            }
            let Ok(entries) = self.platform.contents_of_directory(root_path) else {
                continue;
            };

            for raw_entry in entries {
                if is_cancelled() {
                    break;
                }
                let entry_norm = PlatformPath::normalize_path(&raw_entry);
                let entry_path = PlatformPath::to_path_buf(&entry_norm);
                let file_name = PlatformPath::last_path_component(&entry_norm);

                let Some(matched_client_id) =
                    Self::classify_with_compiled(&file_name, &compiled_signatures)
                else {
                    continue;
                };

                let canonical_key = PlatformPath::comparison_key(
                    &entry_norm,
                    self.platform.paths_are_case_insensitive(),
                );
                // 无论后续是否被排除、活跃锁或安全护栏跳过，已命中第一层命名特征的条目绝不落入第二层未归属区
                if !claimed_canonical_paths.insert(canonical_key) {
                    continue;
                }

                if excluded_matcher.is_excluded_path(&entry_path) {
                    continue;
                }

                let lock_policy = client_lock_policies
                    .get(matched_client_id.as_str())
                    .unwrap_or(&default_lock_policy);

                let Some(inspection) = self.inspect_eligible_top_level_entry(
                    &entry_path,
                    lock_policy,
                    cooldown_cutoff,
                    active_temp_canonical.as_deref(),
                    &self_protected_paths,
                    &mut skipped_protected_count,
                    is_cancelled,
                ) else {
                    continue;
                };

                if inspection.is_directory
                    && inspection.file_count == 0
                    && inspection.size_bytes == 0
                {
                    continue;
                }

                let is_recently_modified = inspection.modified_at > cooldown_cutoff;
                let recommendation = if is_recently_modified {
                    CleanupRecommendation::ReviewSuggested
                } else {
                    CleanupRecommendation::Recommended
                };
                let source_badge = if is_system_temp {
                    "临时文件（/tmp）"
                } else {
                    "临时文件（系统临时目录）"
                };
                let source_badge_key = if is_system_temp {
                    "tmpSystem"
                } else {
                    "tmpUser"
                };
                let location_desc = if is_system_temp {
                    "/tmp"
                } else {
                    "系统用户临时目录"
                };
                let (safety_note, safety_note_msg) = if is_recently_modified {
                    (
                        format!(
                            "近期修改（{} 小时内） · 位于 {location_desc}，疑似仍在使用，批量勾选已跳过，确认无需保留后可手动逐条勾选。",
                            self.cooldown_hours
                        ),
                        LocalizedMessage::with_param(
                            if is_system_temp {
                                "core.temp.aiRecentSystem"
                            } else {
                                "core.temp.aiRecentUser"
                            },
                            "hours",
                            LocalizedParam::Int(self.cooldown_hours),
                        ),
                    )
                } else {
                    (
                        format!(
                            "位于 {location_desc} 的 AI 工具临时项，超过 {} 小时未修改，可安全移入废纸篓。",
                            self.cooldown_hours
                        ),
                        LocalizedMessage::with_param(
                            if is_system_temp {
                                "core.temp.aiSafeSystem"
                            } else {
                                "core.temp.aiSafeUser"
                            },
                            "hours",
                            LocalizedParam::Int(self.cooldown_hours),
                        ),
                    )
                };

                let target_profile = profile_by_id
                    .get(matched_client_id.as_str())
                    .copied()
                    .unwrap_or(&other_profile);
                let rule_id = if is_system_temp {
                    format!("system-tmp-ai-{}", target_profile.id)
                } else {
                    format!("user-tmp-ai-{}", target_profile.id)
                };

                let mut item = CleanableItem::new(
                    target_profile.id.clone(),
                    target_profile.name.clone(),
                    rule_id,
                    file_name.clone(),
                    file_name,
                    entry_path,
                    ScanCategory::Temporary,
                    Some(recommendation),
                    safety_note,
                    inspection.size_bytes,
                    inspection.file_count,
                    inspection.modified_at,
                    inspection.is_directory,
                );
                item.requires_individual_selection = is_recently_modified;
                item.source_badge = Some(source_badge.to_string());
                item.source_badge_key = Some(source_badge_key.to_string());
                item.is_recently_modified = is_recently_modified;
                item.cleanup_snapshot = inspection.cleanup_snapshot;
                item.safety_note_message = Some(safety_note_msg);
                item.temp_lock_policy = Some(lock_policy.clone());

                if target_profile.id == Self::OTHER_AI_TEMP_CLIENT_ID {
                    other_ai_items.push(item);
                } else {
                    built_in_items
                        .entry(target_profile.id.clone())
                        .or_default()
                        .push(item);
                }
            }
        }

        // 第二层扫描（仅系统共享临时目录顶层未归属的当前用户非空普通项，严格仅手选）
        if let Some(ref system_root) = canonical_system_root {
            if !is_cancelled() {
                if let Ok(entries) = self.platform.contents_of_directory(system_root) {
                    for raw_entry in entries {
                        if is_cancelled() {
                            break;
                        }
                        let entry_norm = PlatformPath::normalize_path(&raw_entry);
                        let entry_path = PlatformPath::to_path_buf(&entry_norm);
                        let canonical_key = PlatformPath::comparison_key(
                            &entry_norm,
                            self.platform.paths_are_case_insensitive(),
                        );

                        if claimed_canonical_paths.contains(&canonical_key) {
                            continue;
                        }
                        if excluded_matcher.is_excluded_path(&entry_path) {
                            continue;
                        }

                        let file_name = PlatformPath::last_path_component(&entry_norm);
                        let lower_name = file_name.to_lowercase();
                        if file_name.starts_with('.') {
                            continue;
                        }
                        if IGNORED_SYSTEM_TEMP_PREFIXES
                            .iter()
                            .any(|p| lower_name.starts_with(p))
                        {
                            continue;
                        }

                        let Some(inspection) = self.inspect_eligible_top_level_entry(
                            &entry_path,
                            &default_lock_policy,
                            cooldown_cutoff,
                            active_temp_canonical.as_deref(),
                            &self_protected_paths,
                            &mut skipped_protected_count,
                            is_cancelled,
                        ) else {
                            continue;
                        };

                        if inspection.size_bytes <= 0
                            || (inspection.is_directory && inspection.file_count == 0)
                        {
                            continue;
                        }

                        if !claimed_canonical_paths.insert(canonical_key) {
                            continue;
                        }

                        let is_recently_modified = inspection.modified_at > cooldown_cutoff;
                        let (safety_note, safety_note_msg) = if is_recently_modified {
                            (
                                format!(
                                    "近期修改（{} 小时内） · 位于 /tmp，无法自动确认是否由 AI 工具生成，可能仍在使用，仅支持手动逐条勾选。",
                                    self.cooldown_hours
                                ),
                                LocalizedMessage::with_param(
                                    "core.temp.unattributedRecent",
                                    "hours",
                                    LocalizedParam::Int(self.cooldown_hours),
                                ),
                            )
                        } else {
                            (
                                "位于 /tmp，无法自动确认是否由 AI 工具生成，确认无需保留后可手动逐条勾选。"
                                    .to_string(),
                                LocalizedMessage::new("core.temp.unattributedSafe"),
                            )
                        };

                        let mut item = CleanableItem::new(
                            unattributed_profile.id.clone(),
                            unattributed_profile.name.clone(),
                            "system-tmp-unattributed",
                            file_name.clone(),
                            file_name,
                            entry_path,
                            ScanCategory::Temporary,
                            Some(CleanupRecommendation::ReviewSuggested),
                            safety_note,
                            inspection.size_bytes,
                            inspection.file_count,
                            inspection.modified_at,
                            inspection.is_directory,
                        );
                        item.requires_individual_selection = true;
                        item.source_badge = Some("临时文件（/tmp）".to_string());
                        item.source_badge_key = Some("tmpSystem".to_string());
                        item.is_recently_modified = is_recently_modified;
                        item.cleanup_snapshot = inspection.cleanup_snapshot;
                        item.safety_note_message = Some(safety_note_msg);
                        item.temp_lock_policy = Some(default_lock_policy.clone());

                        unattributed_items.push(item);
                    }
                }
            }
        }

        other_ai_items.sort_by(Self::default_item_sort);
        unattributed_items.sort_by(Self::default_item_sort);

        let other_summary = if other_ai_items.is_empty() {
            None
        } else {
            Some(ClientScanSummary::new(
                other_profile,
                other_ai_items,
                Vec::new(),
                0,
            ))
        };
        let unattributed_summary = if unattributed_items.is_empty() {
            None
        } else {
            Some(ClientScanSummary::new(
                unattributed_profile,
                unattributed_items,
                Vec::new(),
                0,
            ))
        };

        TempDirectoryScanResult {
            built_in_client_items: built_in_items,
            other_ai_temp_summary: other_summary,
            unattributed_temp_summary: unattributed_summary,
            skipped_protected_count,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn inspect_eligible_top_level_entry(
        &self,
        entry_path: &Path,
        lock_policy: &TempLockPolicy,
        cooldown_cutoff: FileTimestamp,
        active_temp_canonical: Option<&str>,
        self_protected_paths: &[String],
        skipped_protected_count: &mut usize,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Option<PathInspectionResult> {
        if is_cancelled() {
            return None;
        }
        let normalized_path = PlatformPath::normalize_path(entry_path);
        let file_name = PlatformPath::last_path_component(&normalized_path);
        let lower_name = file_name.to_lowercase();

        let identity = self.platform.identity(entry_path).ok()?;
        if !matches!(identity.kind, FileKind::Regular | FileKind::Directory) {
            *skipped_protected_count += 1;
            return None;
        }
        if identity.is_hidden_or_system {
            *skipped_protected_count += 1;
            return None;
        }

        let owner = self
            .owner_resolver
            .as_ref()
            .and_then(|f| f(entry_path))
            .or(identity.owner.clone());
        if owner.as_ref() != Some(&self.current_principal) {
            *skipped_protected_count += 1;
            return None;
        }

        if lower_name.ends_with(".sock") {
            *skipped_protected_count += 1;
            return None;
        }

        if self.is_current_app_entry(&lower_name, &normalized_path, self_protected_paths) {
            *skipped_protected_count += 1;
            return None;
        }

        if let Some(active_temp) = active_temp_canonical {
            if PlatformPath::is_equal_or_descendant(
                active_temp,
                &normalized_path,
                self.platform.paths_are_case_insensitive(),
            ) {
                *skipped_protected_count += 1;
                return None;
            }
        }

        if lock_policy.is_active(entry_path, &identity, cooldown_cutoff, self.platform.as_ref()) {
            *skipped_protected_count += 1;
            return None;
        }

        if !self.safety_guard.validate_target(entry_path).is_allowed() {
            *skipped_protected_count += 1;
            return None;
        }

        let platform = self.platform.as_ref();
        let safety_guard = &self.safety_guard;
        let validator = |child_path: &Path, child_identity: &crate::platform::FileIdentity| -> Option<String> {
            let child_raw_name =
                PlatformPath::last_path_component(&PlatformPath::normalize_path(child_path));
            if child_raw_name.to_lowercase().ends_with(".sock") {
                return Some(format!("{child_raw_name}：包含 Unix Domain Socket"));
            }
            if child_identity.kind.is_link_or_reparse_point() {
                let resolved = platform.resolve_symlinks(child_path);
                if !safety_guard.validate_target(&resolved).is_allowed() {
                    return Some(format!("{child_raw_name}：符号链接或重解析点指向受保护路径"));
                }
            }
            if lock_policy.is_active(child_path, child_identity, cooldown_cutoff, platform) {
                return Some(format!("{child_raw_name}：包含活跃锁文件"));
            }
            None
        };

        let inspection = self.sizer.inspect(
            entry_path,
            InspectOptions {
                safety_guard: Some(safety_guard),
                descendant_validator: Some(&validator),
                capture_snapshot: true,
                is_cancelled,
                ..Default::default()
            },
        )?;

        if inspection.protected_descendant_reason.is_some() {
            *skipped_protected_count += 1;
            return None;
        }

        Some(inspection)
    }

    fn canonical_existing_dir(&self, path: &Path) -> Option<PathBuf> {
        let resolved = self.platform.resolve_symlinks(path);
        let identity = self.platform.identity(&resolved).ok()?;
        if identity.kind == FileKind::Directory {
            Some(resolved)
        } else {
            None
        }
    }

    fn canonical_optional_dir_path(&self, raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let path = PathBuf::from(trimmed);
        if self.platform.identity(&path).is_ok() {
            Some(PlatformPath::normalize_path(&self.platform.resolve_symlinks(&path)))
        } else {
            Some(PlatformPath::normalize_path(
                &SafetyGuard::normalize_temp_path(&path, self.platform.as_ref()),
            ))
        }
    }

    fn current_process_protected_paths(&self) -> Vec<String> {
        let mut paths = Vec::new();
        if let Some(exe) = self.platform.current_executable_path() {
            paths.push(PlatformPath::normalize_path(&self.platform.resolve_symlinks(&exe)));
        }
        if let Ok(cwd) = std::env::current_dir() {
            paths.push(PlatformPath::normalize_path(&self.platform.resolve_symlinks(&cwd)));
        }
        paths
    }

    fn is_current_app_entry(
        &self,
        lower_name: &str,
        canonical_path: &str,
        self_protected_paths: &[String],
    ) -> bool {
        for raw_id in self.platform.self_identifiers() {
            let id = raw_id.to_lowercase();
            if id.is_empty() || id.contains("xctest") {
                continue;
            }
            if lower_name == id
                || lower_name.starts_with(&format!("{id}."))
                || lower_name.starts_with(&format!("{id}-"))
                || lower_name.starts_with(&id)
            {
                return true;
            }
        }
        for protected_path in self_protected_paths {
            if PlatformPath::is_equal_or_descendant(
                protected_path,
                canonical_path,
                self.platform.paths_are_case_insensitive(),
            ) {
                return true;
            }
        }
        false
    }

    fn default_item_sort(lhs: &CleanableItem, rhs: &CleanableItem) -> std::cmp::Ordering {
        rhs.size_bytes
            .cmp(&lhs.size_bytes)
            .then_with(|| rhs.modified_at.cmp(&lhs.modified_at))
    }
}
