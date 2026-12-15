use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use crate::models::{
    InventorySourceKind, LocalizedMessage, LocalizedParam, ResolvedInventorySource,
    RuleSafetyProfile, ScanTargetMode,
};
use crate::platform::{
    FileIdentity, FileKind, FileTimestamp, HostPlatformAdapter, PathPlaceholder, PlatformAdapter,
    PlatformFileError, PlatformKind, PlatformPath,
};
use crate::rules::{BuiltInDataProtection, DataProtectionKind};
use crate::safety::policy::{PlatformSafetyPolicy, PolicyViolation};
use crate::safety::temp_lock::TempLockPolicy;

/// 安全策略判定结果（1:1 port of Swift `SafetyDecision`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SafetyDecision {
    Allowed,
    Blocked {
        reason: String,
        localized: Option<LocalizedMessage>,
    },
}

impl SafetyDecision {
    pub const fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed)
    }

    pub fn block_reason(&self) -> Option<&str> {
        match self {
            Self::Allowed => None,
            Self::Blocked { reason, .. } => Some(reason.as_str()),
        }
    }

    pub fn localized_reason(&self) -> Option<&LocalizedMessage> {
        match self {
            Self::Allowed => None,
            Self::Blocked { localized, .. } => localized.as_ref(),
        }
    }

    pub fn blocked_key(reason: impl Into<String>, key: impl Into<String>) -> Self {
        Self::Blocked {
            reason: reason.into(),
            localized: Some(LocalizedMessage::new(key)),
        }
    }

    pub fn blocked_param(
        reason: impl Into<String>,
        key: impl Into<String>,
        param_key: impl Into<String>,
        value: LocalizedParam,
    ) -> Self {
        Self::Blocked {
            reason: reason.into(),
            localized: Some(LocalizedMessage::with_param(key, param_key, value)),
        }
    }

    pub fn blocked_detail(reason: impl Into<String>, localized: Option<LocalizedMessage>) -> Self {
        Self::Blocked {
            reason: reason.into(),
            localized,
        }
    }

    pub fn nested_param(&self, fallback: &str) -> LocalizedParam {
        if let Some(localized) = self.localized_reason() {
            LocalizedParam::Message(Box::new(localized.clone()))
        } else {
            LocalizedParam::String(fallback.to_string())
        }
    }
}

enum IdentityInspection {
    Found(FileIdentity),
    Missing,
    Blocked(SafetyDecision),
}

/// 路径与内容安全护栏（1:1 port of Swift `SafetyGuard`）：
/// 1. 阻止系统关键目录、用户主目录及客户端根目录被整体扫描或删除；
/// 2. 明确排除登录态、凭据、API Key、核心配置、用户知识库及主数据库文件；
/// 3. 在扫描与移入废纸篓前双重校验，并拦截指向受保护路径的符号链接。
#[derive(Clone)]
pub struct SafetyGuard {
    platform: Arc<dyn PlatformAdapter>,
    home_directory: PathBuf,
    platform_policy: PlatformSafetyPolicy,
    home_path_variants: HashSet<String>,
    lower_home_path_variants: HashSet<String>,
    built_in_client_home_roots: Vec<String>,
    client_home_subtrees: Vec<String>,
    caches_path_prefixes: Vec<String>,
    lower_caches_path_prefixes: Vec<String>,
    rebuildable_system_cache_prefixes: Vec<String>,
    lower_rebuildable_system_cache_prefixes: Vec<String>,
    windows_local_app_data_prefixes: Vec<String>,
    /// 已通过三道闸校验的 skills 根（规范化比较键）。仅 `.skillMount` / `.skillCopy` 档位读取；
    /// 由 `SidecarServer` 在盘点后注入，`validate_target` 不接受调用方传入根路径。
    /// 空集时对所有链接/副本 fail-closed。
    skill_mount_roots: HashSet<String>,
}

impl SafetyGuard {
    pub fn default_host() -> Self {
        Self::new(Arc::new(HostPlatformAdapter::new()), None, HashSet::new())
    }

    pub fn for_platform(platform: Arc<dyn PlatformAdapter>) -> Self {
        Self::new(platform, None, HashSet::new())
    }

    pub fn for_home(home_directory: PathBuf) -> Self {
        Self::new(
            Arc::new(HostPlatformAdapter::new()),
            Some(home_directory),
            HashSet::new(),
        )
    }

    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        home_directory: Option<PathBuf>,
        skill_mount_roots: HashSet<String>,
    ) -> Self {
        let input_home = home_directory.unwrap_or_else(|| platform.home_directory());
        let raw_home = PlatformPath::normalize_path(&input_home);
        let resolved_input = PlatformPath::to_path_buf(&raw_home);
        let platform_policy = PlatformSafetyPolicy::new(platform.as_ref(), &resolved_input);

        let built_in_client_home_roots =
            BuiltInDataProtection::paths(DataProtectionKind::HomeCleanupRoot);
        let client_home_subtrees: Vec<String> =
            BuiltInDataProtection::paths(DataProtectionKind::HomeProtectedSubtree)
                .into_iter()
                .map(|s| s.to_lowercase())
                .collect();

        let resolved_home = PlatformPath::normalize_path(&platform.resolve_symlinks(&resolved_input));
        let mut home_path_variants = HashSet::new();
        home_path_variants.insert(raw_home);
        home_path_variants.insert(resolved_home);
        let lower_home_path_variants: HashSet<String> = home_path_variants
            .iter()
            .map(|h| h.to_lowercase())
            .collect();

        let caches_path_prefixes: Vec<String> = home_path_variants
            .iter()
            .map(|h| format!("{h}/Library/Caches/"))
            .collect();
        let lower_caches_path_prefixes: Vec<String> = lower_home_path_variants
            .iter()
            .map(|h| format!("{h}/library/caches/"))
            .collect();

        // `~/Library/Caches/` stays recognised on every platform (pre-existing behaviour,
        // also used by tests running macOS-style layouts on Linux/Windows hosts).
        let mut system_cache_prefixes: HashSet<String> =
            caches_path_prefixes.iter().cloned().collect();
        let mut local_app_data_prefixes: HashSet<String> = HashSet::new();
        let case_insensitive = platform.paths_are_case_insensitive();

        let is_safe_cache_root = |root: &str| -> bool {
            if root.is_empty() || PlatformPath::is_root(root) {
                return false;
            }
            // Never treat an ancestor of `home_directory` (e.g. Windows %LOCALAPPDATA%\Temp
            // when a sandboxed home lives under Temp) as a rebuildable cache root.
            !home_path_variants
                .iter()
                .any(|home| PlatformPath::is_equal_or_descendant(home, root, case_insensitive))
        };

        match platform.platform() {
            PlatformKind::Macos => {}
            PlatformKind::Linux => {
                for home in &home_path_variants {
                    system_cache_prefixes.insert(format!("{home}/.cache/"));
                }
                if let Some(xdg_cache) = platform.resolve(PathPlaceholder::XdgCache) {
                    let raw = PlatformPath::normalize_path(&xdg_cache);
                    let resolved = PlatformPath::normalize_path(&platform.resolve_symlinks(&xdg_cache));
                    for root in [raw, resolved] {
                        if is_safe_cache_root(&root) {
                            let prefix = if root.ends_with('/') {
                                root
                            } else {
                                format!("{root}/")
                            };
                            system_cache_prefixes.insert(prefix);
                        }
                    }
                }
            }
            PlatformKind::Windows => {
                for home in &home_path_variants {
                    local_app_data_prefixes.insert(format!("{home}/appdata/local/").to_lowercase());
                    system_cache_prefixes.insert(format!("{home}/AppData/Local/Temp/"));
                }
                if let Some(local_app_data) = platform.resolve(PathPlaceholder::LocalAppData) {
                    let raw = PlatformPath::normalize_path(&local_app_data);
                    let resolved =
                        PlatformPath::normalize_path(&platform.resolve_symlinks(&local_app_data));
                    for root in [raw, resolved] {
                        if is_safe_cache_root(&root) {
                            let prefix = if root.ends_with('/') {
                                root
                            } else {
                                format!("{root}/")
                            };
                            local_app_data_prefixes.insert(prefix.to_lowercase());
                            let temp_root = format!("{prefix}Temp");
                            if is_safe_cache_root(&temp_root) {
                                system_cache_prefixes.insert(format!("{temp_root}/"));
                            }
                        }
                    }
                }
            }
        }

        let rebuildable_system_cache_prefixes: Vec<String> =
            system_cache_prefixes.into_iter().collect();
        let lower_rebuildable_system_cache_prefixes: Vec<String> = rebuildable_system_cache_prefixes
            .iter()
            .map(|p| p.to_lowercase())
            .collect();
        let windows_local_app_data_prefixes: Vec<String> =
            local_app_data_prefixes.into_iter().collect();

        Self {
            platform,
            home_directory: resolved_input,
            platform_policy,
            home_path_variants,
            lower_home_path_variants,
            built_in_client_home_roots,
            client_home_subtrees,
            caches_path_prefixes,
            lower_caches_path_prefixes,
            rebuildable_system_cache_prefixes,
            lower_rebuildable_system_cache_prefixes,
            windows_local_app_data_prefixes,
            skill_mount_roots,
        }
    }

    pub fn platform(&self) -> &dyn PlatformAdapter {
        self.platform.as_ref()
    }

    pub fn platform_arc(&self) -> Arc<dyn PlatformAdapter> {
        Arc::clone(&self.platform)
    }

    pub fn home_directory(&self) -> &Path {
        &self.home_directory
    }

    /// 返回替换了 skills 根集合的重建实例。
    pub fn with_skill_mount_roots(&self, roots: HashSet<String>) -> Self {
        Self::new(
            Arc::clone(&self.platform),
            Some(self.home_directory.clone()),
            roots,
        )
    }

    /// 从已校验的盘点源派生 `.skillMount` / `.skillCopy` 合法根集合：只取 `SkillsRoot` 且 `allows_cleanup` 的源。
    pub fn skill_mount_root_keys(
        sources: &[ResolvedInventorySource],
        platform: &dyn PlatformAdapter,
    ) -> HashSet<String> {
        let mut keys = HashSet::new();
        for source in sources {
            if source.kind != InventorySourceKind::SkillsRoot || !source.allows_cleanup {
                continue;
            }
            keys.insert(PlatformPath::comparison_key(
                &PlatformPath::normalize_path(&source.path),
                platform.paths_are_case_insensitive(),
            ));
            let normalized = Self::normalize_temp_path(&source.path, platform);
            keys.insert(PlatformPath::comparison_key(
                &PlatformPath::normalize_path(&normalized),
                platform.paths_are_case_insensitive(),
            ));
        }
        keys
    }

    /// 规范化临时目录与祖先符号链接路径（保留末级节点符号链接/重解析点身份不穿透）。
    /// `/tmp` → `/private/tmp` 映射仅适用于 macOS；Linux 的 `/tmp` 与 Windows 路径按自身语义解析祖先目录。
    pub fn normalize_temp_path(path: &Path, platform: &dyn PlatformAdapter) -> PathBuf {
        let normalized_path = PlatformPath::normalize_path(path);
        let standardized = PlatformPath::to_path_buf(&normalized_path);
        // Windows validates each component before resolving aliases to avoid entering a junction.
        if platform.platform() == PlatformKind::Windows {
            return standardized;
        }

        let working = if platform.platform() == PlatformKind::Macos {
            if normalized_path == "/tmp" {
                PathBuf::from("/private/tmp")
            } else if normalized_path.starts_with("/tmp/") {
                PathBuf::from(format!("/private{normalized_path}"))
            } else {
                standardized
            }
        } else {
            standardized
        };

        let resolved = PlatformPath::resolve_existing_ancestors(&working, Some(platform));
        if platform.platform() == PlatformKind::Macos {
            let resolved_norm = PlatformPath::normalize_path(&resolved);
            if resolved_norm == "/tmp" || resolved_norm.starts_with("/tmp/") {
                return PathBuf::from(format!("/private{resolved_norm}"));
            }
        }
        resolved
    }

    /// 校验内置规则在展开子会话或子项时的容器目录本身是否安全。
    pub fn validate_built_in_container(&self, path: &Path) -> SafetyDecision {
        self.validate_base_path(path, true)
    }

    /// 校验社区/本地 ClientPack 插件规则的目标路径。
    pub fn validate_plugin_rule_target(
        &self,
        path: &Path,
        mode: ScanTargetMode,
        safety_profile: RuleSafetyProfile,
    ) -> SafetyDecision {
        let base_decision = match mode {
            ScanTargetMode::Directory => self.validate_target_with_profile(path, safety_profile),
            ScanTargetMode::Children
            | ScanTargetMode::ProjectSessions
            | ScanTargetMode::RecursiveFiles
            | ScanTargetMode::TaskWorkspaces => self.validate_built_in_container(path),
        };
        if !base_decision.is_allowed() {
            return base_decision;
        }

        let case_insensitive = self.platform.paths_are_case_insensitive();
        let homes_to_check = if case_insensitive {
            &self.lower_home_path_variants
        } else {
            &self.home_path_variants
        };

        for candidate in self.path_candidates(path) {
            let comparable_path = if case_insensitive {
                candidate.to_lowercase()
            } else {
                candidate
            };
            for home in homes_to_check {
                // Reject wildcard first-level segments under home whose literal prefix could match
                // any personal, sensitive, exact user root, or built-in client root (e.g. `~/Doc*/...`).
                if let Some(rel_after_home) = comparable_path.strip_prefix(&format!("{home}/")) {
                    if let Some(first_seg) = rel_after_home.split('/').next() {
                        if let Some(prefix) = first_seg.strip_suffix('*') {
                            let prefix_lower = prefix.to_lowercase();
                            for &personal in BLOCKED_PERSONAL_USER_SUBTREES {
                                if personal.to_lowercase().starts_with(&prefix_lower) {
                                    return SafetyDecision::blocked_param(
                                        format!("系统或隐私敏感目录受保护，禁止扫描与清理：~/{personal}"),
                                        "safety.sensitiveUserDir",
                                        "path",
                                        LocalizedParam::String(format!("~/{personal}")),
                                    );
                                }
                            }
                            for &sensitive in BLOCKED_SENSITIVE_USER_SUBTREES {
                                if sensitive.to_lowercase().starts_with(&prefix_lower) {
                                    return SafetyDecision::blocked_param(
                                        format!("系统或隐私敏感目录受保护，禁止扫描与清理：~/{sensitive}"),
                                        "safety.sensitiveUserDir",
                                        "path",
                                        LocalizedParam::String(format!("~/{sensitive}")),
                                    );
                                }
                            }
                            for &root_name in BLOCKED_EXACT_USER_ROOTS {
                                if root_name.to_lowercase().starts_with(&prefix_lower) {
                                    return SafetyDecision::blocked_param(
                                        format!("不能直接清理整个目录，请仅选择其缓存或日志子目录：~/{root_name}"),
                                        "safety.wholeUserRootBlocked",
                                        "path",
                                        LocalizedParam::String(format!("~/{root_name}")),
                                    );
                                }
                            }
                            if mode != ScanTargetMode::Directory && !rel_after_home.contains('/') {
                                for relative_root in &self.built_in_client_home_roots {
                                    if relative_root.to_lowercase().starts_with(&prefix_lower) {
                                        return SafetyDecision::blocked_param(
                                            format!(
                                                "不能直接清理整个目录，请仅选择其缓存或日志子目录：~/{relative_root}"
                                            ),
                                            "safety.wholeUserRootBlocked",
                                            "path",
                                            LocalizedParam::String(format!("~/{relative_root}")),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                for &personal in BLOCKED_PERSONAL_USER_SUBTREES {
                    let rel = if case_insensitive {
                        personal.to_lowercase()
                    } else {
                        personal.to_string()
                    };
                    let full = format!("{home}/{rel}");
                    if comparable_path == full || comparable_path.starts_with(&format!("{full}/")) {
                        return SafetyDecision::blocked_param(
                            format!("系统或隐私敏感目录受保护，禁止扫描与清理：~/{personal}"),
                            "safety.sensitiveUserDir",
                            "path",
                            LocalizedParam::String(format!("~/{personal}")),
                        );
                    }
                }
                if mode != ScanTargetMode::Directory {
                    for relative_root in &self.built_in_client_home_roots {
                        let rel = if case_insensitive {
                            relative_root.to_lowercase()
                        } else {
                            relative_root.clone()
                        };
                        let full = format!("{home}/{rel}");
                        if comparable_path == full {
                            return SafetyDecision::blocked_param(
                                format!(
                                    "不能直接清理整个目录，请仅选择其缓存或日志子目录：~/{relative_root}"
                                ),
                                "safety.wholeUserRootBlocked",
                                "path",
                                LocalizedParam::String(format!("~/{relative_root}")),
                            );
                        }
                    }
                }
            }
        }
        SafetyDecision::Allowed
    }

    /// 校验用户显式添加的「只读代码扫描根目录」是否安全。
    pub fn validate_repo_scan_root(&self, path: &Path) -> SafetyDecision {
        let path_check = self.validate_base_path(path, false);
        if !path_check.is_allowed() {
            return self.remap_repo_scan_root_block(path_check);
        }

        if let Ok(identity) = self.platform.identity(path) {
            if identity.kind.is_link_or_reparse_point() {
                if matches!(identity.kind, FileKind::ReparsePoint { .. }) {
                    return SafetyDecision::blocked_key(
                        "跳过指向扫描目录外部的重解析点/目录联接",
                        "safety.reparseOutside",
                    );
                }
                return SafetyDecision::blocked_key(
                    "跳过指向扫描目录外部的符号链接",
                    "safety.symlinkOutside",
                );
            }
        }

        let case_insensitive = self.platform.paths_are_case_insensitive();
        let homes = if case_insensitive {
            &self.lower_home_path_variants
        } else {
            &self.home_path_variants
        };

        for candidate in self.path_candidates(path) {
            let comparable = if case_insensitive {
                candidate.to_lowercase()
            } else {
                candidate.clone()
            };
            if self.platform.platform() == PlatformKind::Windows
                && !PlatformPath::has_windows_drive_prefix(&candidate)
            {
                return SafetyDecision::blocked_param(
                    format!("系统、同步目录或用户数据受保护：{candidate}"),
                    "safety.platform.systemOrSyncProtected",
                    "path",
                    LocalizedParam::String(candidate),
                );
            }
            for home in homes {
                let prefix = format!("{home}/");
                let Some(rest) = comparable.strip_prefix(&prefix) else {
                    continue;
                };
                let relative = rest.to_lowercase();
                let cloud_prefixes = [
                    "library/mobile documents",
                    "onedrive",
                    "dropbox",
                    "google drive",
                ];
                if cloud_prefixes
                    .iter()
                    .any(|p| relative == *p || relative.starts_with(&format!("{p}/")))
                    || relative.starts_with("onedrive - ")
                {
                    return SafetyDecision::blocked_param(
                        format!("云盘同步目录受保护，禁止作为代码根目录：{candidate}"),
                        "safety.repoRoot.cloudSyncProtected",
                        "path",
                        LocalizedParam::String(candidate),
                    );
                }
            }
        }

        SafetyDecision::Allowed
    }

    fn remap_repo_scan_root_block(&self, decision: SafetyDecision) -> SafetyDecision {
        let Some(localized) = decision.localized_reason().cloned() else {
            return decision;
        };
        let path_param = match localized.params.get("path") {
            Some(LocalizedParam::String(v)) => v.clone(),
            _ => String::new(),
        };
        match localized.key.as_str() {
            "safety.homeDirBlocked" => SafetyDecision::blocked_key(
                "不能将用户主目录作为扫描目录，请选择具体的代码目录",
                "safety.repoRoot.homeDir",
            ),
            "safety.systemRootBlocked" | "safety.systemProtectedDir" => {
                SafetyDecision::blocked_param(
                    format!("系统目录不可作为扫描目录：{path_param}"),
                    "safety.repoRoot.systemDir",
                    "path",
                    LocalizedParam::String(path_param),
                )
            }
            "safety.sensitiveUserDir" => SafetyDecision::blocked_param(
                format!("系统或隐私配置目录不可作为扫描目录：{path_param}"),
                "safety.repoRoot.sensitiveUserDir",
                "path",
                LocalizedParam::String(path_param),
            ),
            "safety.wholeUserRootBlocked" => {
                let stripped = path_param.strip_prefix("~/").unwrap_or(&path_param);
                let is_generic = UNINSTALL_FORBIDDEN_USER_ROOTS
                    .iter()
                    .any(|r| r.eq_ignore_ascii_case(stripped));
                if is_generic {
                    SafetyDecision::blocked_param(
                        format!("请勿直接选择整个个人目录（{path_param}），请选择其中的代码子目录"),
                        "safety.repoRoot.topLevelUserDir",
                        "path",
                        LocalizedParam::String(path_param),
                    )
                } else {
                    SafetyDecision::blocked_param(
                        format!("该目录已由内置客户端规则自动扫描，无需手动添加：{path_param}"),
                        "safety.repoRoot.builtInClientDir",
                        "path",
                        LocalizedParam::String(path_param),
                    )
                }
            }
            _ => decision,
        }
    }

    /// 校验单条待展示或待移入废纸篓的目标路径（默认 `.standard` 档位），不遍历目录内容。
    pub fn validate_target(&self, path: &Path) -> SafetyDecision {
        self.validate_target_internal(path, false, RuleSafetyProfile::Standard)
    }

    /// 校验单条目标路径（指定安全档位），不遍历目录内容。
    pub fn validate_target_with_profile(
        &self,
        path: &Path,
        safety_profile: RuleSafetyProfile,
    ) -> SafetyDecision {
        self.validate_target_internal(path, false, safety_profile)
    }

    /// 校验单条显式覆盖的目标路径。执行清理时仍须复核目录后代。
    pub fn validate_user_override_target(&self, path: &Path) -> SafetyDecision {
        self.validate_target_internal(path, true, RuleSafetyProfile::Standard)
    }

    fn validate_target_internal(
        &self,
        path: &Path,
        allow_user_override: bool,
        safety_profile: RuleSafetyProfile,
    ) -> SafetyDecision {
        let path_check = self.validate_base_path(path, false);
        if !path_check.is_allowed() {
            return path_check;
        }

        if safety_profile == RuleSafetyProfile::SkillMount {
            return self.validate_skill_mount_target(path, allow_user_override);
        }
        if safety_profile == RuleSafetyProfile::SkillCopy {
            return self.validate_skill_copy_target(path);
        }

        let identity = match self.inspect_identity_for_safety(path) {
            IdentityInspection::Found(info) => {
                let inspection = self.validate_node(path, &info, RuleSafetyProfile::Standard);
                if !inspection.is_allowed() {
                    return inspection;
                }
                Some(info)
            }
            IdentityInspection::Missing => None,
            IdentityInspection::Blocked(decision) => return decision,
        };

        let is_link_or_reparse = identity
            .as_ref()
            .is_some_and(|id| id.kind.is_link_or_reparse_point());
        if is_link_or_reparse {
            let resolved = self.platform.resolve_symlinks(path);
            let norm_self = PlatformPath::normalize_path(path);
            let parent_path = PlatformPath::parent(&norm_self).map_or_else(
                || norm_self.clone(),
                |p| {
                    let parent_buf = PlatformPath::to_path_buf(&p);
                    PlatformPath::normalize_path(&self.platform.resolve_symlinks(&parent_buf))
                },
            );
            let resolved_path = PlatformPath::normalize_path(&resolved);
            if !PlatformPath::is_equal_or_descendant(
                &resolved_path,
                &parent_path,
                self.platform.paths_are_case_insensitive(),
            ) {
                if matches!(
                    identity.as_ref().map(|i| i.kind),
                    Some(FileKind::ReparsePoint { .. })
                ) {
                    return SafetyDecision::blocked_key(
                        "跳过指向扫描目录外部的重解析点/目录联接",
                        "safety.reparseOutside",
                    );
                }
                return SafetyDecision::blocked_key(
                    "跳过指向扫描目录外部的符号链接",
                    "safety.symlinkOutside",
                );
            }

            if let Ok(resolved_identity) = self.platform.identity(&resolved) {
                let special = Self::validate_special_node(&resolved_identity, &resolved);
                if !special.is_allowed() {
                    return special;
                }

                if !allow_user_override
                    && matches!(
                        safety_profile,
                        RuleSafetyProfile::Standard | RuleSafetyProfile::DevCache
                    )
                {
                    let check = self.validate_entry(
                        &resolved,
                        resolved_identity.kind == FileKind::Directory,
                    );
                    if let Some(reason) = check.block_reason() {
                        let reason_owned = reason.to_string();
                        return SafetyDecision::blocked_param(
                            format!("符号链接指向受保护条目：{reason_owned}"),
                            "safety.symlinkToProtected",
                            "reason",
                            check.nested_param(&reason_owned),
                        );
                    }
                }
            }
        }

        let is_directory = identity
            .as_ref()
            .is_some_and(|i| i.kind == FileKind::Directory);
        if allow_user_override || safety_profile == RuleSafetyProfile::EphemeralWorkspace {
            SafetyDecision::Allowed
        } else {
            self.validate_soft_protection(path, is_directory)
        }
    }

    fn validate_skill_mount_target(&self, path: &Path, allow_user_override: bool) -> SafetyDecision {
        // 1. Windows 不放宽重解析点保护。
        if self.platform.platform() == PlatformKind::Windows {
            if let Ok(identity) = self.platform.identity(path) {
                if identity.kind.is_link_or_reparse_point() {
                    return SafetyDecision::blocked_key(
                        "Windows 符号链接或重解析点受保护",
                        "safety.windows.reparseProtected",
                    );
                }
            }
            return self.validate_target_internal(
                path,
                allow_user_override,
                RuleSafetyProfile::Standard,
            );
        }

        // 2. 链接父目录必须在已校验的根集合内。
        if !self.parent_in_skill_mount_roots(path) {
            return SafetyDecision::blocked_key(
                "符号链接不在已校验的 skills 根内",
                "safety.skillMount.outsideRoot",
            );
        }

        let Ok(identity) = self.platform.identity(path) else {
            return self.validate_target_internal(
                path,
                allow_user_override,
                RuleSafetyProfile::Standard,
            );
        };
        if identity.kind != FileKind::Symlink {
            // 不是符号链接：`.skillMount` 对真实目录不生效，走原规则。
            return self.validate_target_internal(
                path,
                allow_user_override,
                RuleSafetyProfile::Standard,
            );
        }

        // 3. 只放行悬空链接（readlink 目标显式返回 NotFound，不把 AccessDenied/IoError 误判为悬空）。
        let Some(raw_target) = self.platform.read_link(path) else {
            return SafetyDecision::blocked_key(
                "无法读取符号链接目标",
                "safety.skillMount.notDangling",
            );
        };
        if raw_target.is_empty() {
            return SafetyDecision::blocked_key(
                "无法读取符号链接目标",
                "safety.skillMount.notDangling",
            );
        }
        let resolved_target = Self::resolve_single_hop_link_target(&raw_target, path);
        match self.platform.identity(&resolved_target) {
            Ok(_) => {
                return SafetyDecision::blocked_key(
                    "符号链接目标仍然存在，不是悬空链接",
                    "safety.skillMount.notDangling",
                );
            }
            Err(PlatformFileError::NotFound(_)) => {
                // genuinely dangling
            }
            Err(_) => {
                return SafetyDecision::blocked_key(
                    "无法验证符号链接目标状态",
                    "safety.skillMount.notDangling",
                );
            }
        }

        // 4. 目标路径仍过硬保护（凭据目录、socket 等）。
        let hard_check = self.validate_hard_protection(
            &PlatformPath::normalize_path(&resolved_target),
            false,
            false,
            false,
        );
        if !hard_check.is_allowed() {
            return hard_check;
        }

        SafetyDecision::Allowed
    }

    pub fn resolve_single_hop_link_target(raw_target: &str, link_path: &Path) -> PathBuf {
        let normalized_target = if PlatformPath::is_absolute(raw_target) {
            PlatformPath::normalize(raw_target)
        } else {
            let parent_norm = PlatformPath::parent(&PlatformPath::normalize_path(link_path))
                .unwrap_or_else(|| "/".to_string());
            let joined = if parent_norm.ends_with('/') {
                format!("{parent_norm}{raw_target}")
            } else {
                format!("{parent_norm}/{raw_target}")
            };
            PlatformPath::normalize(&joined)
        };
        PlatformPath::to_path_buf(&normalized_target)
    }

    fn validate_skill_copy_target(&self, path: &Path) -> SafetyDecision {
        if !self.parent_in_skill_mount_roots(path) {
            return SafetyDecision::blocked_key(
                "目录不在已校验的 skills 根内",
                "safety.skillCopy.outsideRoot",
            );
        }

        let Ok(identity) = self.platform.identity(path) else {
            return SafetyDecision::blocked_key(
                "无法验证技能目录状态",
                "safety.skillCopy.notDirectory",
            );
        };

        if identity.kind.is_link_or_reparse_point() {
            if self.platform.platform() == PlatformKind::Windows {
                return SafetyDecision::blocked_key(
                    "Windows 符号链接或重解析点受保护",
                    "safety.windows.reparseProtected",
                );
            }
            return SafetyDecision::blocked_key(
                "不允许将符号链接作为技能目录副本清理",
                "safety.skillCopy.symlinkBlocked",
            );
        }

        let inspection = self.validate_node(path, &identity, RuleSafetyProfile::SkillCopy);
        if !inspection.is_allowed() {
            return inspection;
        }

        if identity.kind != FileKind::Directory {
            return SafetyDecision::blocked_key(
                "仅允许清理真实技能目录副本",
                "safety.skillCopy.notDirectory",
            );
        }

        self.validate_hard_protection(&PlatformPath::normalize_path(path), false, false, false)
    }

    fn parent_in_skill_mount_roots(&self, path: &Path) -> bool {
        let norm_path = PlatformPath::normalize_path(path);
        let Some(parent_norm_str) = PlatformPath::parent(&norm_path) else {
            return false;
        };
        let parent_buf = PlatformPath::to_path_buf(&parent_norm_str);
        let case_insensitive = self.platform.paths_are_case_insensitive();
        let raw_parent_key = PlatformPath::comparison_key(&parent_norm_str, case_insensitive);
        let norm_parent = Self::normalize_temp_path(&parent_buf, self.platform.as_ref());
        let norm_parent_key = PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&norm_parent),
            case_insensitive,
        );
        self.skill_mount_roots.contains(&raw_parent_key)
            || self.skill_mount_roots.contains(&norm_parent_key)
    }

    /// 校验单个文件或子目录是否命中硬保护或受保护数据库文件（供 `.skillCopy` 预检与后代校验使用）
    pub fn validate_skill_copy_entry(&self, path: &Path, is_directory: bool) -> SafetyDecision {
        let hard_check =
            self.validate_hard_protection(&PlatformPath::normalize_path(path), false, false, false);
        if !hard_check.is_allowed() {
            return hard_check;
        }
        if !is_directory {
            let file_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(path));
            let lower_name = file_name.to_lowercase();
            let ext = PlatformPath::path_extension(Self::database_base_name(&lower_name));
            if PROTECTED_DATABASE_EXTENSIONS.contains(&ext.as_str()) {
                return SafetyDecision::blocked_param(
                    format!("受保护的数据库文件：{file_name}"),
                    "safety.protectedDatabaseFile",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }
        }
        SafetyDecision::Allowed
    }

    /// 校验单个文件或子目录的名称与扩展名是否属于受保护资产
    pub fn validate_entry(&self, path: &Path, is_directory: bool) -> SafetyDecision {
        let hard_check =
            self.validate_hard_protection(&PlatformPath::normalize_path(path), false, false, false);
        if !hard_check.is_allowed() {
            return hard_check;
        }
        self.validate_soft_protection(path, is_directory)
    }

    pub fn validate_descendant(
        &self,
        path: &Path,
        identity: &FileIdentity,
        allow_user_override: bool,
        safety_profile: RuleSafetyProfile,
        worktree_root: Option<&Path>,
    ) -> SafetyDecision {
        if safety_profile == RuleSafetyProfile::RepoWorktree
            && PlatformPath::last_path_component(&PlatformPath::normalize_path(path))
                .eq_ignore_ascii_case(".git")
        {
            if identity.kind == FileKind::Regular {
                if let (Some(root), Some(parent)) = (worktree_root, path.parent()) {
                    if PlatformPath::normalize_path(parent) == PlatformPath::normalize_path(root) {
                        return self.validate_node(path, identity, safety_profile);
                    }
                }
            }
            if let Some(root) = worktree_root {
                if self.is_inside_rebuildable_dependency_cache(path, root) {
                    return self.validate_node(path, identity, safety_profile);
                }
            }
            return SafetyDecision::blocked_key(
                "此工作树包含嵌套的 Git 仓库。为保护仓库内容，已阻止清理。",
                "safety.worktree.nestedRepository",
            );
        }

        let inspection = self.validate_node(path, identity, safety_profile);
        if !inspection.is_allowed() {
            return inspection;
        }

        if safety_profile == RuleSafetyProfile::SkillCopy {
            return self.validate_skill_copy_entry(path, identity.kind == FileKind::Directory);
        }

        if allow_user_override {
            return self.validate_hard_protection(
                &PlatformPath::normalize_path(path),
                false,
                false,
                false,
            );
        }

        if safety_profile == RuleSafetyProfile::RepoWorktree {
            let in_build_artifact = worktree_root
                .is_some_and(|root| self.is_inside_rebuildable_build_artifact(path, root));
            return self.validate_hard_protection(
                &PlatformPath::normalize_path(path),
                false,
                in_build_artifact,
                false,
            );
        }

        if matches!(
            safety_profile,
            RuleSafetyProfile::EphemeralWorkspace | RuleSafetyProfile::DevCache
        ) {
            return self.validate_hard_protection(
                &PlatformPath::normalize_path(path),
                false,
                true,
                false,
            );
        }

        self.validate_entry(path, identity.kind == FileKind::Directory)
    }

    fn validate_node(
        &self,
        path: &Path,
        identity: &FileIdentity,
        safety_profile: RuleSafetyProfile,
    ) -> SafetyDecision {
        if self.platform.platform() == PlatformKind::Windows {
            if identity.kind.is_link_or_reparse_point() {
                return SafetyDecision::blocked_key(
                    "Windows 符号链接或重解析点受保护",
                    "safety.windows.reparseProtected",
                );
            }
            // Git for Windows 默认对 linked worktree 的 `.git` 指针文件设置 FILE_ATTRIBUTE_HIDDEN。
            let is_allowed_windows_worktree_git_pointer = matches!(
                safety_profile,
                RuleSafetyProfile::EphemeralWorkspace | RuleSafetyProfile::RepoWorktree
            ) && identity.kind == FileKind::Regular
                && PlatformPath::last_path_component(&PlatformPath::normalize_path(path))
                    .eq_ignore_ascii_case(".git");
            if identity.is_hidden_or_system && !is_allowed_windows_worktree_git_pointer {
                return SafetyDecision::blocked_key(
                    "Windows 隐藏或系统条目受保护",
                    "safety.windows.hiddenOrSystem",
                );
            }
            if identity.kind == FileKind::Regular && self.platform.has_active_file_lock(path) {
                return SafetyDecision::blocked_key(
                    "文件正被 Windows 进程占用，请关闭相关应用后重新扫描",
                    "safety.windows.fileLocked",
                );
            }
        }
        Self::validate_special_node(identity, path)
    }

    fn validate_soft_protection(&self, path: &Path, is_directory: bool) -> SafetyDecision {
        let file_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(path));
        let lower_name = file_name.to_lowercase();

        if lower_name.is_empty() || lower_name == "." || lower_name == ".." {
            return SafetyDecision::blocked_key("无效的文件名", "safety.invalidFileName");
        }

        if is_directory {
            if lower_name == ".git" {
                return SafetyDecision::blocked_param(
                    format!("受保护的应用状态或敏感目录：{file_name}"),
                    "safety.protectedAppStateDir",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }
            if USER_DATA_PROTECTED_DIRECTORY_NAMES.contains(&lower_name.as_str())
                && !self.is_inside_rebuildable_system_cache_directory(path)
            {
                return SafetyDecision::blocked_param(
                    format!("受保护的应用状态/用户数据目录：{file_name}"),
                    "safety.protectedUserDataDir",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }
        } else {
            if PROTECTED_FILE_NAMES.contains(&lower_name.as_str())
                || protected_client_config_names().contains(&lower_name)
            {
                return SafetyDecision::blocked_param(
                    format!("受保护的核心配置文件：{file_name}"),
                    "safety.protectedConfigFile",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }

            if PROTECTED_FILE_PREFIXES
                .iter()
                .any(|prefix| lower_name.starts_with(prefix))
            {
                return SafetyDecision::blocked_param(
                    format!("受保护的核心配置文件：{file_name}"),
                    "safety.protectedConfigFile",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }

            let ext = PlatformPath::path_extension(Self::database_base_name(&lower_name));
            if PROTECTED_DATABASE_EXTENSIONS.contains(&ext.as_str()) {
                // 仅允许 macOS ~/Library/Caches/ 下由 URLCache 生成的临时 Cache.db* 文件
                if self.is_macos_url_cache_file(path, &lower_name) {
                    return SafetyDecision::Allowed;
                }
                return SafetyDecision::blocked_param(
                    format!("受保护的数据库文件：{file_name}"),
                    "safety.protectedDatabaseFile",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }
        }

        SafetyDecision::Allowed
    }

    /// 清理前复核目标与目录后代（便捷重载）。
    pub fn validate_target_recursively(
        &self,
        path: &Path,
        allow_user_override: bool,
        safety_profile: RuleSafetyProfile,
    ) -> SafetyDecision {
        self.validate_target_recursively_with_options(
            path,
            allow_user_override,
            safety_profile,
            &|| false,
            None,
            None,
        )
    }

    /// 清理前复核目标与目录后代，支持取消检查、临时锁策略和单次遍历观察者回调。
    /// 使用 `PlatformAdapter` 逐层显式遍历，绝不穿透符号链接或 Windows 重解析点/目录联接。
    pub fn validate_target_recursively_with_options(
        &self,
        path: &Path,
        allow_user_override: bool,
        safety_profile: RuleSafetyProfile,
        is_cancelled: &dyn Fn() -> bool,
        temp_lock_policy: Option<&TempLockPolicy>,
        mut observe_entry: Option<&mut dyn FnMut(&FileIdentity, bool)>,
    ) -> SafetyDecision {
        if is_cancelled() {
            return SafetyDecision::blocked_key("操作已取消，未完成安全检查", "safety.cancelled");
        }
        let base_decision =
            self.validate_target_internal(path, allow_user_override, safety_profile);
        if !base_decision.is_allowed() {
            return base_decision;
        }

        let root_identity = match self.inspect_identity_for_safety(path) {
            IdentityInspection::Found(info) => info,
            IdentityInspection::Missing => return SafetyDecision::Allowed,
            IdentityInspection::Blocked(decision) => return decision,
        };
        if let Some(ref mut observe) = observe_entry {
            observe(&root_identity, true);
        }

        let lock_cutoff = temp_lock_policy
            .map(|p| FileTimestamp::now().adding_secs(-p.cooldown_hours * 3600));
        let is_active_temp_lock = |candidate: &Path, identity: &FileIdentity| -> bool {
            match (temp_lock_policy, lock_cutoff) {
                (Some(policy), Some(cutoff)) => {
                    policy.is_active(candidate, identity, cutoff, self.platform.as_ref())
                }
                _ => false,
            }
        };
        let active_lock_decision = || {
            SafetyDecision::blocked_key(
                "临时条目正在被进程使用（检测到活跃锁文件），请等待任务结束后再清理",
                "safety.workspace.activeTaskLock",
            )
        };

        if is_active_temp_lock(path, &root_identity) {
            return active_lock_decision();
        }

        if root_identity.kind != FileKind::Directory {
            return SafetyDecision::Allowed;
        }

        let mut directory_stack: Vec<PathBuf> = vec![path.to_path_buf()];
        while let Some(current_dir) = directory_stack.pop() {
            if is_cancelled() {
                return SafetyDecision::blocked_key(
                    "操作已取消，未完成安全检查",
                    "safety.cancelled",
                );
            }
            let Ok(children) = self.platform.contents_of_directory(&current_dir) else {
                return SafetyDecision::blocked_key("无法检查目录内容", "safety.cannotInspectDir");
            };

            for child_path in children {
                if is_cancelled() {
                    return SafetyDecision::blocked_key(
                        "操作已取消，未完成安全检查",
                        "safety.cancelled",
                    );
                }
                let Ok(child_identity) = self.platform.identity(&child_path) else {
                    let name =
                        PlatformPath::last_path_component(&PlatformPath::normalize_path(&child_path));
                    return SafetyDecision::blocked_param(
                        format!("无法检查目录内的条目：{name}"),
                        "safety.cannotInspectDirEntry",
                        "name",
                        LocalizedParam::String(name),
                    );
                };

                if is_active_temp_lock(&child_path, &child_identity) {
                    return active_lock_decision();
                }
                if let Some(ref mut observe) = observe_entry {
                    observe(&child_identity, false);
                }

                let decision = self.validate_recursive_descendant(
                    &child_path,
                    &child_identity,
                    path,
                    &root_identity,
                    allow_user_override,
                    safety_profile,
                );
                if !decision.is_allowed() {
                    return decision;
                }
                if child_identity.kind == FileKind::Directory {
                    directory_stack.push(child_path);
                }
            }
        }

        SafetyDecision::Allowed
    }

    pub fn is_nested_mount(
        &self,
        identity: &FileIdentity,
        root: &FileIdentity,
        _safety_profile: RuleSafetyProfile,
    ) -> bool {
        identity.kind == FileKind::Directory && identity.volume_id != root.volume_id
    }

    fn inspect_identity_for_safety(&self, path: &Path) -> IdentityInspection {
        match self.platform.identity(path) {
            Ok(id) => IdentityInspection::Found(id),
            Err(PlatformFileError::NotFound(_)) => IdentityInspection::Missing,
            Err(_) => {
                let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(path));
                IdentityInspection::Blocked(SafetyDecision::blocked_param(
                    format!("无法检查条目权限或文件信息：{name}"),
                    "safety.cannotInspectDirEntry",
                    "name",
                    LocalizedParam::String(name),
                ))
            }
        }
    }

    /// Shared by scan-time inspection and live cleanup using the identity from the current walk.
    pub fn validate_recursive_descendant(
        &self,
        child_path: &Path,
        child_identity: &FileIdentity,
        root_path: &Path,
        root_identity: &FileIdentity,
        allow_user_override: bool,
        safety_profile: RuleSafetyProfile,
    ) -> SafetyDecision {
        let descendant_check = self.validate_descendant(
            child_path,
            child_identity,
            allow_user_override,
            safety_profile,
            Some(root_path),
        );
        if let Some(reason) = descendant_check.block_reason() {
            let reason_owned = reason.to_string();
            return SafetyDecision::blocked_param(
                format!("目录内包含受保护内容：{reason_owned}"),
                "safety.dirContainsProtected",
                "reason",
                descendant_check.nested_param(&reason_owned),
            );
        }

        if child_identity.kind.is_link_or_reparse_point()
            && safety_profile != RuleSafetyProfile::RepoWorktree
        {
            let resolved = self.platform.resolve_symlinks(child_path);
            let resolved_normalized = PlatformPath::normalize_path(&resolved);
            let hard_link_check = self.validate_hard_protection(
                &resolved_normalized,
                false,
                !allow_user_override
                    && matches!(
                        safety_profile,
                        RuleSafetyProfile::EphemeralWorkspace | RuleSafetyProfile::DevCache
                    ),
                false,
            );
            if let Some(reason) = hard_link_check.block_reason() {
                let reason_owned = reason.to_string();
                return SafetyDecision::blocked_param(
                    format!("目录内的符号链接指向受保护内容：{reason_owned}"),
                    "safety.dirSymlinkToProtected",
                    "reason",
                    hard_link_check.nested_param(&reason_owned),
                );
            }
            if let Ok(resolved_identity) = self.platform.identity(&resolved) {
                let special_check = Self::validate_special_node(&resolved_identity, &resolved);
                if let Some(reason) = special_check.block_reason() {
                    let reason_owned = reason.to_string();
                    return SafetyDecision::blocked_param(
                        format!("目录内的符号链接指向特殊系统节点：{reason_owned}"),
                        "safety.dirSymlinkToSpecial",
                        "reason",
                        special_check.nested_param(&reason_owned),
                    );
                }
            }
        }

        if self.is_nested_mount(child_identity, root_identity, safety_profile) {
            let name =
                PlatformPath::last_path_component(&PlatformPath::normalize_path(child_path));
            return SafetyDecision::blocked_param(
                format!("目录内包含其他挂载卷：{name}"),
                "safety.dirContainsMount",
                "name",
                LocalizedParam::String(name),
            );
        }

        SafetyDecision::Allowed
    }

    // MARK: - Uninstall Validation

    /// 校验卸载计划中的单个目标。
    pub fn validate_uninstall_target(&self, path: &Path) -> SafetyDecision {
        let raw = PlatformPath::normalize_path(path);
        if raw.is_empty() || !PlatformPath::is_absolute(&raw) {
            return SafetyDecision::blocked_key("无效的路径", "safety.invalidPath");
        }
        if self.platform.platform() == PlatformKind::Windows {
            if let Some(detail) = self.windows_reparse_boundary(path) {
                return SafetyDecision::blocked_detail(detail.reason, Some(detail.localized));
            }
        }

        let case_insensitive = self.platform.paths_are_case_insensitive();
        for candidate in self.path_candidates(path) {
            let hard = self.validate_hard_protection(&candidate, true, true, true);
            if !hard.is_allowed() {
                return hard;
            }

            let system_check = Self::validate_system_path(&candidate, case_insensitive);
            if !system_check.is_allowed() {
                return system_check;
            }

            let comparable_path = if case_insensitive {
                candidate.to_lowercase()
            } else {
                candidate
            };
            let homes = if case_insensitive {
                &self.lower_home_path_variants
            } else {
                &self.home_path_variants
            };
            if homes.contains(&comparable_path) {
                return SafetyDecision::blocked_key(
                    "用户主目录不允许作为卸载目标",
                    "safety.homeDirUninstallBlocked",
                );
            }

            for home in homes {
                for &relative in BLOCKED_SENSITIVE_USER_SUBTREES {
                    let rel = if case_insensitive {
                        relative.to_lowercase()
                    } else {
                        relative.to_string()
                    };
                    let full = format!("{home}/{rel}");
                    let prefix = format!("{full}/");
                    if comparable_path != full && !comparable_path.starts_with(&prefix) {
                        continue;
                    }
                    let is_residue_parent = UNINSTALL_RESIDUE_PARENTS.contains(&relative);
                    let is_direct_child = comparable_path
                        .strip_prefix(&prefix)
                        .is_some_and(|rem| !rem.is_empty() && !rem.contains('/'));
                    if is_residue_parent && is_direct_child {
                        continue;
                    }
                    return SafetyDecision::blocked_param(
                        format!("系统或隐私敏感目录受保护，禁止卸载清理：~/{relative}"),
                        "safety.sensitiveUserUninstallBlocked",
                        "path",
                        LocalizedParam::String(format!("~/{relative}")),
                    );
                }

                for &relative in UNINSTALL_FORBIDDEN_USER_ROOTS {
                    let rel = if case_insensitive {
                        relative.to_lowercase()
                    } else {
                        relative.to_string()
                    };
                    if comparable_path == format!("{home}/{rel}") {
                        return SafetyDecision::blocked_param(
                            format!("不能整体移除通用目录：~/{relative}"),
                            "safety.genericUserRootUninstallBlocked",
                            "path",
                            LocalizedParam::String(format!("~/{relative}")),
                        );
                    }
                }
            }
        }

        match self.inspect_identity_for_safety(path) {
            IdentityInspection::Found(identity) => Self::validate_special_node(&identity, path),
            IdentityInspection::Missing => SafetyDecision::Allowed,
            IdentityInspection::Blocked(decision) => decision,
        }
    }

    /// 移入前复核卸载目标及目录后代。
    pub fn validate_uninstall_target_recursively(
        &self,
        path: &Path,
        is_cancelled: &dyn Fn() -> bool,
    ) -> SafetyDecision {
        let base = self.validate_uninstall_target(path);
        if !base.is_allowed() {
            return base;
        }
        let root_identity = match self.inspect_identity_for_safety(path) {
            IdentityInspection::Found(info) => {
                if info.kind != FileKind::Directory {
                    return SafetyDecision::Allowed;
                }
                info
            }
            IdentityInspection::Missing => return SafetyDecision::Allowed,
            IdentityInspection::Blocked(decision) => return decision,
        };

        let mut stack = vec![path.to_path_buf()];
        while let Some(directory) = stack.pop() {
            if is_cancelled() {
                return SafetyDecision::blocked_key(
                    "操作已取消，未完成安全检查",
                    "safety.cancelled",
                );
            }
            let Ok(children) = self.platform.contents_of_directory(&directory) else {
                return SafetyDecision::blocked_key("无法检查目录内容", "safety.cannotInspectDir");
            };
            for child in children {
                if is_cancelled() {
                    return SafetyDecision::blocked_key(
                        "操作已取消，未完成安全检查",
                        "safety.cancelled",
                    );
                }
                let raw_name =
                    PlatformPath::last_path_component(&PlatformPath::normalize_path(&child));
                let lower_name = raw_name.to_lowercase();
                if SYSTEM_PROTECTED_STORAGE_NAMES.contains(&lower_name.as_str()) {
                    return SafetyDecision::blocked_param(
                        format!("目录内包含系统凭据目录：{lower_name}"),
                        "safety.dirContainsSystemCred",
                        "name",
                        LocalizedParam::String(lower_name),
                    );
                }
                let Ok(identity) = self.platform.identity(&child) else {
                    return SafetyDecision::blocked_param(
                        format!("无法检查目录内的条目：{raw_name}"),
                        "safety.cannotInspectDirEntry",
                        "name",
                        LocalizedParam::String(raw_name),
                    );
                };
                let special_check = Self::validate_special_node(&identity, &child);
                if !special_check.is_allowed() {
                    return special_check;
                }
                if identity.kind == FileKind::Directory
                    && identity.volume_id != root_identity.volume_id
                {
                    return SafetyDecision::blocked_key(
                        "跳过跨文件系统或嵌套挂载目录",
                        "safety.nestedMount",
                    );
                }
                if self.platform.platform() == PlatformKind::Windows
                    && identity.kind.is_link_or_reparse_point()
                {
                    return SafetyDecision::blocked_key(
                        "Windows 符号链接或重解析点受保护",
                        "safety.windows.reparseProtected",
                    );
                }
                if identity.kind == FileKind::Directory {
                    stack.push(child);
                }
            }
        }
        SafetyDecision::Allowed
    }

    // MARK: - Private Helpers

    fn validate_hard_protection(
        &self,
        path: &str,
        allow_container_roots: bool,
        allow_client_data_override: bool,
        allow_uninstall_client_roots: bool,
    ) -> SafetyDecision {
        let normalized_path = PlatformPath::normalize(path);
        if let Some(detail) = self.platform_policy.violation_detail(
            &normalized_path,
            allow_container_roots,
            allow_client_data_override,
            allow_uninstall_client_roots,
        ) {
            return SafetyDecision::blocked_detail(detail.reason, Some(detail.localized));
        }

        let lower_path = normalized_path.to_lowercase();
        let components: Vec<&str> = lower_path.split('/').filter(|s| !s.is_empty()).collect();
        let file_name = PlatformPath::last_path_component(&normalized_path);
        let lower_file_name = file_name.to_lowercase();
        let base_name = Self::database_base_name(&lower_file_name);

        // 系统级凭据目录与 Socket 文件始终禁止清理，不受风险覆盖影响
        if let Some(&component) = components
            .iter()
            .find(|c| SYSTEM_PROTECTED_STORAGE_NAMES.contains(c))
        {
            return SafetyDecision::blocked_param(
                format!("已锁定系统凭据目录：{component}"),
                "safety.lockedSystemCredDir",
                "name",
                LocalizedParam::String(component.to_string()),
            );
        }
        if lower_file_name.ends_with(".sock") {
            return SafetyDecision::blocked_param(
                format!("Unix Domain Socket 文件不允许清理：{file_name}"),
                "safety.unixSocket",
                "name",
                LocalizedParam::String(file_name),
            );
        }

        // 普通清理及其风险确认均保留客户端登录态、主库与凭据保护。
        // 只有专用校验档位和白名单卸载可以放宽这组检查。
        if !allow_client_data_override {
            if let Some(&component) = components
                .iter()
                .find(|c| HARD_PROTECTED_STORAGE_NAMES.contains(c))
            {
                return SafetyDecision::blocked_param(
                    format!("已锁定登录态或客户端数据：{component}"),
                    "safety.lockedLoginOrData",
                    "name",
                    LocalizedParam::String(component.to_string()),
                );
            }

            if let Some(subtree) = self.client_home_subtrees.iter().find(|subtree| {
                self.lower_home_path_variants.iter().any(|home| {
                    let root = format!("{home}/{subtree}");
                    lower_path == root || lower_path.starts_with(&format!("{root}/"))
                })
            }) {
                return SafetyDecision::blocked_param(
                    format!("已锁定凭据或客户端存储：~/{subtree}"),
                    "safety.lockedCredOrStorage",
                    "path",
                    LocalizedParam::String(format!("~/{subtree}")),
                );
            }

            let is_codex_state_db =
                components.contains(&".codex") && Self::is_codex_state_database_name(base_name);
            if MAIN_DATABASE_NAMES.contains(&base_name)
                || protected_client_database_names().contains(base_name)
                || is_codex_state_db
            {
                return SafetyDecision::blocked_param(
                    format!("已锁定客户端主数据库及附属文件：{file_name}"),
                    "safety.lockedMainDatabase",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }

            let fuzzy_credential_hit = !Self::is_non_credential_static_asset(base_name)
                && CREDENTIAL_KEYWORDS.iter().any(|kw| base_name.contains(kw));
            let base_ext = PlatformPath::path_extension(base_name);
            if CREDENTIAL_FILE_NAMES.contains(&base_name)
                || CREDENTIAL_FILE_PREFIXES
                    .iter()
                    .any(|p| base_name.starts_with(p))
                || fuzzy_credential_hit
                || CREDENTIAL_EXTENSIONS.contains(&base_ext.as_str())
            {
                return SafetyDecision::blocked_param(
                    format!("已锁定登录凭据或密钥：{file_name}"),
                    "safety.lockedCredentialFile",
                    "name",
                    LocalizedParam::String(file_name),
                );
            }
        }

        SafetyDecision::Allowed
    }

    fn validate_special_node(identity: &FileIdentity, path: &Path) -> SafetyDecision {
        if identity.kind.is_special_node() {
            let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(path));
            return SafetyDecision::blocked_param(
                format!("特殊系统节点（Socket/FIFO/设备文件）不允许清理：{name}"),
                "safety.specialSystemNode",
                "name",
                LocalizedParam::String(name),
            );
        }
        SafetyDecision::Allowed
    }

    fn relative_parent_segments(&self, path: &Path, root: &Path) -> Vec<String> {
        let Some(parent) = path.parent() else {
            return Vec::new();
        };
        let case_insensitive = self.platform.paths_are_case_insensitive();
        let normalized_root =
            PlatformPath::comparison_key(&PlatformPath::normalize_path(root), case_insensitive);
        let normalized_parent =
            PlatformPath::comparison_key(&PlatformPath::normalize_path(parent), case_insensitive);
        let prefix = if normalized_root.ends_with('/') {
            normalized_root
        } else {
            format!("{normalized_root}/")
        };
        let Some(relative) = normalized_parent.strip_prefix(&prefix) else {
            return Vec::new();
        };
        relative
            .split('/')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase())
            .collect()
    }

    fn is_inside_rebuildable_dependency_cache(&self, path: &Path, root: &Path) -> bool {
        let segments = self.relative_parent_segments(path, root);
        if segments.is_empty() {
            return false;
        }
        for (index, segment) in segments.iter().enumerate() {
            if REBUILDABLE_DEPENDENCY_CACHE_ANCESTORS.contains(&segment.as_str()) {
                return true;
            }
            if segment == ".build"
                && index + 1 < segments.len()
                && matches!(segments[index + 1].as_str(), "checkouts" | "repositories")
            {
                return true;
            }
            if segment == ".yarn"
                && index + 1 < segments.len()
                && matches!(segments[index + 1].as_str(), "cache" | "unplugged")
            {
                return true;
            }
            if segment == "target" && index + 1 < segments.len() {
                return true;
            }
        }
        false
    }

    fn is_inside_rebuildable_build_artifact(&self, path: &Path, root: &Path) -> bool {
        let segments = self.relative_parent_segments(path, root);
        if segments.is_empty() {
            return false;
        }
        for (index, segment) in segments.iter().enumerate() {
            if REBUILDABLE_BUILD_ARTIFACT_ANCESTORS.contains(&segment.as_str())
                || segment.starts_with("cmake-build-")
            {
                return true;
            }
            if segment == ".yarn"
                && index + 1 < segments.len()
                && matches!(segments[index + 1].as_str(), "cache" | "unplugged")
            {
                return true;
            }
        }
        false
    }

    fn database_base_name(name: &str) -> &str {
        for suffix in DATABASE_SIDECAR_SUFFIXES {
            if let Some(stripped) = name.strip_suffix(suffix) {
                return stripped;
            }
        }
        name
    }

    fn validate_base_path(&self, path: &Path, allow_home_subdirectory_roots: bool) -> SafetyDecision {
        let raw = PlatformPath::normalize_path(path);
        if raw.is_empty() || !PlatformPath::is_absolute(&raw) {
            return SafetyDecision::blocked_key("仅支持本地文件路径", "safety.localFileOnly");
        }

        if let Some(detail) = self.platform_policy.violation_detail(
            &raw,
            allow_home_subdirectory_roots,
            false,
            false,
        ) {
            return SafetyDecision::blocked_detail(detail.reason, Some(detail.localized));
        }

        if self.platform.platform() == PlatformKind::Windows {
            if let Some(detail) = self.windows_reparse_boundary(path) {
                return SafetyDecision::blocked_detail(detail.reason, Some(detail.localized));
            }
        }

        let candidates = self.path_candidates(path);
        let case_insensitive = self.platform.paths_are_case_insensitive();
        for candidate in candidates {
            let hard_check = self.validate_hard_protection(
                &candidate,
                allow_home_subdirectory_roots,
                false,
                false,
            );
            if !hard_check.is_allowed() {
                return hard_check;
            }

            let system_check = Self::validate_system_path(&candidate, case_insensitive);
            if !system_check.is_allowed() {
                return system_check;
            }

            if case_insensitive {
                if self.lower_home_path_variants.contains(&candidate.to_lowercase()) {
                    return SafetyDecision::blocked_key(
                        "用户主目录不允许作为清理目标",
                        "safety.homeDirBlocked",
                    );
                }
            } else if self.home_path_variants.contains(&candidate) {
                return SafetyDecision::blocked_key(
                    "用户主目录不允许作为清理目标",
                    "safety.homeDirBlocked",
                );
            }

            let homes_to_check = if case_insensitive {
                &self.lower_home_path_variants
            } else {
                &self.home_path_variants
            };
            let comparable_path = if case_insensitive {
                candidate.to_lowercase()
            } else {
                candidate
            };

            for home in homes_to_check {
                for &relative_sensitive in BLOCKED_SENSITIVE_USER_SUBTREES {
                    let rel = if case_insensitive {
                        relative_sensitive.to_lowercase()
                    } else {
                        relative_sensitive.to_string()
                    };
                    let full = format!("{home}/{rel}");
                    if comparable_path == full || comparable_path.starts_with(&format!("{full}/")) {
                        return SafetyDecision::blocked_param(
                            format!("系统或隐私敏感目录受保护，禁止扫描与清理：~/{relative_sensitive}"),
                            "safety.sensitiveUserDir",
                            "path",
                            LocalizedParam::String(format!("~/{relative_sensitive}")),
                        );
                    }
                }

                for &relative_root in BLOCKED_EXACT_USER_ROOTS {
                    let rel = if case_insensitive {
                        relative_root.to_lowercase()
                    } else {
                        relative_root.to_string()
                    };
                    let full = format!("{home}/{rel}");
                    if comparable_path == full {
                        return SafetyDecision::blocked_param(
                            format!(
                                "不能直接清理整个目录，请仅选择其缓存或日志子目录：~/{relative_root}"
                            ),
                            "safety.wholeUserRootBlocked",
                            "path",
                            LocalizedParam::String(format!("~/{relative_root}")),
                        );
                    }
                }

                if !allow_home_subdirectory_roots {
                    for relative_root in &self.built_in_client_home_roots {
                        let rel = if case_insensitive {
                            relative_root.to_lowercase()
                        } else {
                            relative_root.clone()
                        };
                        let full = format!("{home}/{rel}");
                        if comparable_path == full {
                            return SafetyDecision::blocked_param(
                                format!(
                                    "不能直接清理整个目录，请仅选择其缓存或日志子目录：~/{relative_root}"
                                ),
                                "safety.wholeUserRootBlocked",
                                "path",
                                LocalizedParam::String(format!("~/{relative_root}")),
                            );
                        }
                    }
                }
            }
        }

        SafetyDecision::Allowed
    }

    fn windows_reparse_boundary(&self, target: &Path) -> Option<PolicyViolation> {
        let mut path = PlatformPath::normalize_path(target);
        let mut components: Vec<PathBuf> = Vec::new();

        #[cfg(not(windows))]
        let stop_at_home: Option<String> = {
            let lower_path = path.to_lowercase();
            self.lower_home_path_variants
                .iter()
                .find(|home| {
                    lower_path == **home || lower_path.starts_with(&format!("{home}/"))
                })
                .cloned()
        };

        while !PlatformPath::is_root(&path) {
            components.push(PlatformPath::to_path_buf(&path));
            #[cfg(not(windows))]
            if let Some(ref stop_home) = stop_at_home {
                if path.to_lowercase() == *stop_home {
                    break;
                }
            }
            let Some(parent) = PlatformPath::parent(&path) else {
                break;
            };
            if parent == path {
                break;
            }
            path = parent;
        }

        for component in components.into_iter().rev() {
            match self.platform.identity(&component) {
                Ok(identity) => {
                    if identity.kind.is_link_or_reparse_point() {
                        let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(
                            &component,
                        ));
                        return Some(PolicyViolation {
                            reason: format!("路径包含受保护的 Windows 符号链接或重解析点：{name}"),
                            localized: LocalizedMessage::with_param(
                                "safety.windows.pathContainsReparse",
                                "name",
                                LocalizedParam::String(name),
                            ),
                        });
                    }
                }
                Err(PlatformFileError::NotFound(_)) => {
                    break; // Missing rule paths on an uninstalled client are normal.
                }
                Err(_) => {
                    let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(
                        &component,
                    ));
                    return Some(PolicyViolation {
                        reason: format!("无法确认 Windows 路径安全：{name}"),
                        localized: LocalizedMessage::with_param(
                            "safety.windows.cannotVerifyPath",
                            "name",
                            LocalizedParam::String(name),
                        ),
                    });
                }
            }
        }

        None
    }

    fn path_candidates(&self, path: &Path) -> Vec<String> {
        let raw = PlatformPath::normalize_path(path);
        let resolved = PlatformPath::normalize_path(&self.platform.resolve_symlinks(path));
        if raw == resolved {
            vec![raw]
        } else {
            vec![raw, resolved]
        }
    }

    fn is_inside_rebuildable_system_cache_directory(&self, path: &Path) -> bool {
        let candidates = self.path_candidates(path);
        if self.platform.paths_are_case_insensitive() {
            let prefix_matched = candidates.iter().any(|candidate| {
                let lower = candidate.to_lowercase();
                self.lower_rebuildable_system_cache_prefixes
                    .iter()
                    .any(|p| lower.starts_with(p))
            });
            if prefix_matched {
                return true;
            }
            if self.platform.platform() == PlatformKind::Windows {
                return candidates.iter().any(|candidate| {
                    let lower = candidate.to_lowercase();
                    for prefix in &self.windows_local_app_data_prefixes {
                        if let Some(relative) = lower.strip_prefix(prefix.as_str()) {
                            let segments: Vec<&str> =
                                relative.split('/').filter(|s| !s.is_empty()).collect();
                            // 仅当位于 %LOCALAPPDATA%/<app>/.../cache(s)/... 子目录内时视作可重建缓存
                            if segments.len() >= 3
                                && segments[1..segments.len() - 1]
                                    .iter()
                                    .any(|s| *s == "cache" || *s == "caches")
                            {
                                return true;
                            }
                        }
                    }
                    false
                });
            }
            return false;
        }

        candidates.iter().any(|candidate| {
            self.rebuildable_system_cache_prefixes
                .iter()
                .any(|p| candidate.starts_with(p))
        })
    }

    fn is_macos_url_cache_file(&self, path: &Path, lower_file_name: &str) -> bool {
        if Self::database_base_name(lower_file_name) != "cache.db" {
            return false;
        }
        let resolved_path = PlatformPath::normalize_path(&self.platform.resolve_symlinks(path));
        if self.platform.paths_are_case_insensitive() {
            let lower = resolved_path.to_lowercase();
            self.lower_caches_path_prefixes
                .iter()
                .any(|p| lower.starts_with(p))
        } else {
            self.caches_path_prefixes
                .iter()
                .any(|p| resolved_path.starts_with(p))
        }
    }

    fn validate_system_path(path: &str, case_insensitive: bool) -> SafetyDecision {
        let comparable_path = if case_insensitive {
            path.to_lowercase()
        } else {
            path.to_string()
        };
        let is_exact_blocked = if case_insensitive {
            lower_blocked_exact_system_paths().contains(&comparable_path)
        } else {
            BLOCKED_EXACT_SYSTEM_PATHS.contains(&comparable_path.as_str())
        };
        if path.is_empty() || PlatformPath::is_root(path) || is_exact_blocked {
            return SafetyDecision::blocked_param(
                format!("系统根目录或核心路径不允许操作：{path}"),
                "safety.systemRootBlocked",
                "path",
                LocalizedParam::String(path.to_string()),
            );
        }

        if case_insensitive {
            for root in lower_blocked_system_roots() {
                if comparable_path == *root || comparable_path.starts_with(&format!("{root}/")) {
                    return SafetyDecision::blocked_param(
                        format!("系统受保护目录不允许操作：{path}"),
                        "safety.systemProtectedDir",
                        "path",
                        LocalizedParam::String(path.to_string()),
                    );
                }
            }
        } else {
            for &root in BLOCKED_SYSTEM_ROOTS {
                if comparable_path == root || comparable_path.starts_with(&format!("{root}/")) {
                    return SafetyDecision::blocked_param(
                        format!("系统受保护目录不允许操作：{path}"),
                        "safety.systemProtectedDir",
                        "path",
                        LocalizedParam::String(path.to_string()),
                    );
                }
            }
        }

        if PlatformPath::has_windows_drive_prefix(&comparable_path) && comparable_path.len() > 3 {
            let lower_win = comparable_path.to_lowercase();
            let after_drive = &lower_win[3..];
            const WINDOWS_BLOCKED_EXACT: &[&str] = &[
                "program files",
                "program files (x86)",
                "programdata",
                "users",
            ];
            if WINDOWS_BLOCKED_EXACT.contains(&after_drive) {
                return SafetyDecision::blocked_param(
                    format!("系统根目录或核心路径不允许操作：{path}"),
                    "safety.systemRootBlocked",
                    "path",
                    LocalizedParam::String(path.to_string()),
                );
            }
            const WINDOWS_BLOCKED_ROOTS: &[&str] = &[
                "windows",
                "$recycle.bin",
                "system volume information",
                "recovery",
                "boot",
                "program files/windowsapps",
            ];
            for root in WINDOWS_BLOCKED_ROOTS {
                if after_drive == *root || after_drive.starts_with(&format!("{root}/")) {
                    return SafetyDecision::blocked_param(
                        format!("系统受保护目录不允许操作：{path}"),
                        "safety.systemProtectedDir",
                        "path",
                        LocalizedParam::String(path.to_string()),
                    );
                }
            }
        }

        SafetyDecision::Allowed
    }

    fn is_non_credential_static_asset(lower_base_name: &str) -> bool {
        if lower_base_name.ends_with(".d.ts") {
            return true;
        }
        let ext = PlatformPath::path_extension(lower_base_name);
        NON_CREDENTIAL_STATIC_ASSET_EXTENSIONS.contains(&ext.as_str())
    }

    /// Matches `^state(?:_[0-9]+)?\.sqlite$` without regex.
    fn is_codex_state_database_name(name: &str) -> bool {
        let Some(rest) = name.strip_prefix("state") else {
            return false;
        };
        let Some(middle) = rest.strip_suffix(".sqlite") else {
            return false;
        };
        if middle.is_empty() {
            return true;
        }
        let Some(digits) = middle.strip_prefix('_') else {
            return false;
        };
        !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
    }
}

// MARK: - Policy Constants (1:1 with Swift SafetyGuard)

fn protected_client_config_names() -> &'static HashSet<String> {
    static CACHE: OnceLock<HashSet<String>> = OnceLock::new();
    CACHE.get_or_init(|| {
        BuiltInDataProtection::paths(DataProtectionKind::ConfigName)
            .into_iter()
            .map(|s| s.to_lowercase())
            .collect()
    })
}

fn protected_client_database_names() -> &'static HashSet<String> {
    static CACHE: OnceLock<HashSet<String>> = OnceLock::new();
    CACHE.get_or_init(|| {
        BuiltInDataProtection::paths(DataProtectionKind::DatabaseName)
            .into_iter()
            .map(|s| s.to_lowercase())
            .collect()
    })
}

fn lower_blocked_exact_system_paths() -> &'static HashSet<String> {
    static CACHE: OnceLock<HashSet<String>> = OnceLock::new();
    CACHE.get_or_init(|| {
        BLOCKED_EXACT_SYSTEM_PATHS
            .iter()
            .map(|s| s.to_lowercase())
            .collect()
    })
}

fn lower_blocked_system_roots() -> &'static [String] {
    static CACHE: OnceLock<Vec<String>> = OnceLock::new();
    CACHE.get_or_init(|| {
        BLOCKED_SYSTEM_ROOTS
            .iter()
            .map(|s| s.to_lowercase())
            .collect()
    })
}

const BLOCKED_EXACT_SYSTEM_PATHS: &[&str] = &[
    "/",
    "/System",
    "/Library",
    "/Applications",
    "/Users",
    "/Volumes",
    "/bin",
    "/sbin",
    "/usr",
    "/etc",
    "/private",
    "/private/etc",
    "/private/var",
    "/var",
    "/dev",
    "/cores",
    "/opt",
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
];

const BLOCKED_SYSTEM_ROOTS: &[&str] = &[
    "/System",
    "/usr",
    "/bin",
    "/sbin",
    "/etc",
    "/private/etc",
    "/dev",
    "/cores",
    "/Library/Keychains",
    "/Library/Preferences",
    "/private/var/db",
    "/var/db",
    "/private/var/root",
    "/var/root",
];

const BLOCKED_PERSONAL_USER_SUBTREES: &[&str] = &[
    "Desktop",
    "Documents",
    "Downloads",
    "Pictures",
    "Movies",
    "Music",
    "Public",
];

const BLOCKED_SENSITIVE_USER_SUBTREES: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    "Library/Keychains",
    "Library/Preferences",
    "Library/Cookies",
    "Library/HTTPStorages",
    "Library/Accounts",
    "Library/Mail",
    "Library/Messages",
    "Library/Safari",
    "Library/Application Support/AddressBook",
];

const BLOCKED_EXACT_USER_ROOTS: &[&str] = &[
    "Desktop",
    "Documents",
    "Downloads",
    "Pictures",
    "Movies",
    "Music",
    "Public",
    "Applications",
    "Library",
    "Library/Application Support",
    "Library/Caches",
    "Library/Logs",
    ".config",
    ".local",
    ".local/share",
    ".cache",
];

const UNINSTALL_RESIDUE_PARENTS: &[&str] = &[
    "Library/Preferences",
    "Library/HTTPStorages",
    "Library/Cookies",
];

const UNINSTALL_FORBIDDEN_USER_ROOTS: &[&str] = &[
    "Desktop",
    "Documents",
    "Downloads",
    "Pictures",
    "Movies",
    "Videos",
    "Music",
    "Public",
    "Applications",
    "AppData",
    "AppData/Local",
    "AppData/Local/Programs",
    "AppData/Roaming",
    "Library",
    "Library/Application Support",
    "Library/Caches",
    "Library/Logs",
    ".config",
    ".local",
    ".local/bin",
    ".local/share",
    ".cache",
];

const SYSTEM_PROTECTED_STORAGE_NAMES: &[&str] = &["keychains", ".ssh", ".gnupg"];

const HARD_PROTECTED_STORAGE_NAMES: &[&str] = &[
    "local storage",
    "session storage",
    "indexeddb",
    "webstorage",
    "globalstorage",
    "workspacestorage",
    "httpstorages",
    "cookies",
];

const USER_DATA_PROTECTED_DIRECTORY_NAMES: &[&str] = &[
    "databases",
    "database",
    "memory",
    "memories",
    "memories_v2",
    "projects",
    "skills",
    "commands",
    "hooks",
    "plugins",
    "extensions",
];

const CREDENTIAL_FILE_NAMES: &[&str] = &[
    "auth.json",
    "auth.lock",
    "credentials.json",
    "credentials",
    ".credentials.yaml",
    "oauth_creds.json",
    "google_accounts.json",
    "trae-jwt-token",
    "zcode-auth-store.dat",
    "inner-provider-api-keys.dat",
    ".env",
    ".netrc",
    ".npmrc",
    ".pypirc",
    "id_rsa",
    "id_rsa.pub",
    "id_ed25519",
    "id_ed25519.pub",
    "known_hosts",
    "authorized_keys",
    "token.json",
    "tokens.json",
    "secrets.json",
    "cookies",
    "singletoncookie",
    "local state",
    "login data",
    "login data for account",
];

const PROTECTED_FILE_NAMES: &[&str] = &[
    "daemon.id",
    "preferences",
    "settings.json",
    "setting.json",
    "settings.yaml",
    "public_config.json",
    "automations.json",
    "config.json",
    "config.toml",
    "config.yaml",
    "config.yml",
    "models.json",
    "models-store.json",
    "mcp.json",
    "mcp-config.json",
    "argv.json",
    "keybindings.json",
    "agents.md",
    "memory.md",
    "history.jsonl",
    "installation_id",
];

const CREDENTIAL_FILE_PREFIXES: &[&str] = &[".env.", "auth.json."];
const PROTECTED_FILE_PREFIXES: &[&str] = &["config.toml.", "settings.json."];

const CREDENTIAL_KEYWORDS: &[&str] = &[
    "api_key",
    "apikey",
    "api-key",
    "secret",
    "credential",
    "private_key",
    "private-key",
    "oauth",
    "access_token",
    "refresh_token",
    "id_token",
    "keychain",
    "passwd",
    "password",
];

const MAIN_DATABASE_NAMES: &[&str] = &["state.vscdb", "state.vscdb.backup"];
const DATABASE_SIDECAR_SUFFIXES: &[&str] = &["-wal", "-shm", "-journal"];
const PROTECTED_DATABASE_EXTENSIONS: &[&str] = &["sqlite", "sqlite3", "vscdb", "db", "realm"];

const CREDENTIAL_EXTENSIONS: &[&str] = &[
    "keychain",
    "keychain-db",
    "pem",
    "p12",
    "pfx",
    "key",
    "jks",
    "keystore",
    "kdbx",
];

const NON_CREDENTIAL_STATIC_ASSET_EXTENSIONS: &[&str] = &[
    "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "icns", "bmp", "woff", "woff2", "ttf",
    "otf", "eot", "css", "scss", "less", "map", "o", "a", "rlib", "wasm", "mp3", "mp4", "wav",
    "mov", "avi", "mkv", "pdf",
];

const REBUILDABLE_DEPENDENCY_CACHE_ANCESTORS: &[&str] = &[
    "node_modules",
    ".pnpm",
    ".pnpm-store",
    "pods",
    "carthage",
    "bower_components",
    "deriveddata",
    ".venv",
    "venv",
    ".tox",
    ".nox",
];

const REBUILDABLE_BUILD_ARTIFACT_ANCESTORS: &[&str] = &[
    ".build",
    ".swiftpm",
    "deriveddata",
    "pods",
    "carthage",
    "node_modules",
    ".pnpm",
    ".pnpm-store",
    "bower_components",
    "vendor",
    "target",
    ".gradle",
    ".mvn",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".astro",
    ".output",
    ".turbo",
    ".vite",
    ".parcel-cache",
    ".angular",
    ".cache",
    ".webpack",
    ".rollup.cache",
    "coverage",
    ".nyc_output",
    "playwright-report",
    "test-results",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".tox",
    ".nox",
    ".eggs",
];
