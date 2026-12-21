use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::models::{CleanupRecommendation, LocalizedMessage, LocalizedParam, RuleSafetyProfile, ScanCategory};
use crate::platform::{FileIdentity, FileKind, PlatformAdapter, PlatformPath};
use crate::rules::{AIClientProfile, BuiltInClientRules};
use crate::safety::SafetyGuard;
use crate::scan::{DirectorySizer, InspectOptions};
use crate::storage::ProjectProtectionStore;
use crate::uninstall::install_catalog::{
    ClientInstallSpec, InstallRuleCatalog, PackageManagerKind, UninstallTier,
};
use crate::uninstall::models::{
    ClientInstallStatus, FileIdentityToken, RunningCheck, UninstallBlocker, UninstallEntry,
    UninstallEntryKind, UninstallError, UninstallPlan, UninstallSkippedEntry,
};
use crate::uninstall::runner::{
    PackageInstallState, PackageManagerRunner, RunningProcessListing, RunningProcessMatcher,
    SystemRunningProcessLister,
};
use crate::uninstall::windows_registry::{
    discover_windows_app_paths, discover_windows_uninstallers_for_spec,
    SystemWindowsUninstallRegistry, WindowsUninstallRegistryEntry,
    WindowsUninstallRegistryListing, WindowsUninstallerStep,
};

struct Candidate {
    id: String,
    kind: UninstallEntryKind,
    tier: UninstallTier,
    display_name: String,
    path: PathBuf,
    windows_uninstaller: Option<WindowsUninstallerStep>,
}

/// 由规则声明生成卸载计划（1:1 port of Swift `UninstallPlanner`）。
/// 计划只包含规则白名单内、已存在且通过 `SafetyGuard::validate_uninstall_target` 的目标；前端无法影响路径或命令。
#[derive(Clone)]
pub struct UninstallPlanner {
    platform: Arc<dyn PlatformAdapter>,
    safety_guard: SafetyGuard,
    sizer: DirectorySizer,
    runner: PackageManagerRunner,
    process_lister: Arc<dyn RunningProcessListing>,
    windows_registry: Arc<dyn WindowsUninstallRegistryListing>,
    project_protection: Option<ProjectProtectionStore>,
    profiles: HashMap<String, AIClientProfile>,
    specs: HashMap<String, ClientInstallSpec>,
}

impl UninstallPlanner {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        safety_guard: Option<SafetyGuard>,
        profiles: Option<Vec<AIClientProfile>>,
        specs: Option<HashMap<String, ClientInstallSpec>>,
        runner: Option<PackageManagerRunner>,
        process_lister: Option<Arc<dyn RunningProcessListing>>,
        project_protection: Option<ProjectProtectionStore>,
    ) -> Self {
        let guard_to_use =
            safety_guard.unwrap_or_else(|| SafetyGuard::new(Arc::clone(&platform), None, HashSet::new()));
        let sizer = DirectorySizer::new(Arc::clone(&platform));
        let runner = runner.unwrap_or_else(|| PackageManagerRunner::new(Arc::clone(&platform), None, None));
        let process_lister = process_lister.unwrap_or_else(|| {
            Arc::new(SystemRunningProcessLister::new(platform.platform(), None))
        });
        let windows_registry: Arc<dyn WindowsUninstallRegistryListing> =
            Arc::new(SystemWindowsUninstallRegistry::new(Arc::clone(&platform)));
        let resolved_profiles = profiles.unwrap_or_else(|| {
            BuiltInClientRules::profiles_for(platform.as_ref(), Some(&guard_to_use))
        });
        let mut profiles_map = HashMap::new();
        for p in resolved_profiles {
            profiles_map.entry(p.id.clone()).or_insert(p);
        }
        let specs = specs.unwrap_or_else(|| InstallRuleCatalog::specs(platform.as_ref()));
        Self {
            platform,
            safety_guard: guard_to_use,
            sizer,
            runner,
            process_lister,
            windows_registry,
            project_protection,
            profiles: profiles_map,
            specs,
        }
    }

    pub fn with_windows_registry(
        mut self,
        windows_registry: Arc<dyn WindowsUninstallRegistryListing>,
    ) -> Self {
        self.windows_registry = windows_registry;
        self
    }

    fn effective_specs_with_registry(
        &self,
    ) -> (
        HashMap<String, ClientInstallSpec>,
        Vec<WindowsUninstallRegistryEntry>,
    ) {
        let mut specs = self.specs.clone();
        if self.platform.platform() != crate::platform::PlatformKind::Windows {
            return (specs, Vec::new());
        }
        let entries = self.windows_registry.list_entries();
        let discovered = discover_windows_app_paths(&specs, self.platform.as_ref(), &entries);
        for (profile_id, app_map) in discovered {
            let Some(spec) = specs.get_mut(&profile_id) else {
                continue;
            };
            for (app_id, extra_paths) in app_map {
                if let Some(app) = spec.apps.iter_mut().find(|a| a.id == app_id) {
                    app.paths.extend(extra_paths);
                }
            }
        }
        (specs, entries)
    }

    fn effective_specs(&self) -> HashMap<String, ClientInstallSpec> {
        self.effective_specs_with_registry().0
    }

    pub fn supported_client_ids(&self) -> HashSet<String> {
        self.specs
            .keys()
            .filter(|id| self.profiles.contains_key(*id))
            .cloned()
            .collect()
    }

    /// 廉价的安装状态：仅检查应用 / 二进制是否存在，以及包管理器 bin 目录中是否有同名可执行文件。
    pub fn install_statuses(&self) -> HashMap<String, ClientInstallStatus> {
        let effective_specs = self.effective_specs();
        let mut installed_specs: HashMap<&str, &ClientInstallSpec> = HashMap::new();
        for (id, spec) in &effective_specs {
            if self.profiles.contains_key(id)
                && spec.has_installable_artifacts()
                && self.is_installed_cheaply(spec)
            {
                installed_specs.insert(id.as_str(), spec);
            }
        }
        let executables = if installed_specs.is_empty() {
            Vec::new()
        } else {
            self.process_lister.running_executables()
        };

        let mut out = HashMap::new();
        for id in effective_specs.keys() {
            if !self.profiles.contains_key(id) {
                continue;
            }
            let Some(spec) = installed_specs.get(id.as_str()) else {
                out.insert(
                    id.clone(),
                    ClientInstallStatus {
                        installed: false,
                        running: false,
                    },
                );
                continue;
            };
            let excluded_apps = Self::other_app_paths_in(&effective_specs, id);
            let running = RunningProcessMatcher::first_match(
                &executables,
                &spec.app_paths(),
                &spec.process_names(),
                self.platform.paths_are_case_insensitive(),
                &excluded_apps,
            )
            .is_some();
            out.insert(
                id.clone(),
                ClientInstallStatus {
                    installed: true,
                    running,
                },
            );
        }
        out
    }

    fn is_installed_cheaply(&self, spec: &ClientInstallSpec) -> bool {
        if spec
            .apps
            .iter()
            .any(|app| app.paths.iter().any(|p| self.exists(p)))
        {
            return true;
        }
        if spec
            .binaries
            .iter()
            .any(|bin| bin.paths.iter().any(|p| self.exists(p)))
        {
            return true;
        }
        if spec.packages.iter().any(|pkg| {
            pkg.manager == PackageManagerKind::Scoop
                && self.exists(&self.platform.home_directory().join("scoop/apps").join(&pkg.name))
        }) {
            return true;
        }
        let hints: Vec<String> = spec
            .packages
            .iter()
            .flat_map(|p| p.process_names.iter().cloned())
            .collect();
        !hints.is_empty() && self.runner.binary_hint_exists(&hints)
    }

    fn exists(&self, path: &Path) -> bool {
        self.platform.identity(path).is_ok()
    }

    pub fn plan(
        &self,
        client_id: &str,
        include_user_data: bool,
        include_credentials: bool,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Result<UninstallPlan, UninstallError> {
        let Some(profile) = self.profiles.get(client_id) else {
            return Err(UninstallError::UnknownClient(client_id.to_string()));
        };
        let (effective_specs, registry_entries) = self.effective_specs_with_registry();
        let Some(spec) = effective_specs.get(client_id) else {
            return Err(UninstallError::UnknownClient(client_id.to_string()));
        };

        // 凭据层是「彻底清除」，隐含用户数据层。
        let user_data = include_user_data || include_credentials;
        let mut allowed: HashSet<UninstallTier> =
            HashSet::from([UninstallTier::App, UninstallTier::Residual]);
        if user_data {
            allowed.insert(UninstallTier::UserData);
        }
        if include_credentials {
            allowed.insert(UninstallTier::Credentials);
        }

        // 先探测包管理器步骤：若 Windows GUI 应用已由 winget 管理，则交由 winget 卸载，不再直接把安装目录移入回收站。
        // （Scoop 多用于 CLI 工具如 opencode，不抑制独立桌面版 GUI 应用条目。）
        let mut package_entries: Vec<UninstallEntry> = Vec::new();
        let mut has_windows_gui_package_manager = false;
        for package in &spec.packages {
            if is_cancelled() {
                break;
            }
            let (state, step) = self.runner.detect(package);
            if state == PackageInstallState::Installed {
                if let Some(step) = step {
                    if self.platform.platform() == crate::platform::PlatformKind::Windows
                        && package.manager == PackageManagerKind::Winget
                    {
                        has_windows_gui_package_manager = true;
                    }
                    package_entries.push(UninstallEntry {
                        id: format!("pkg:{}", package.id),
                        kind: UninstallEntryKind::Package,
                        tier: UninstallTier::App,
                        display_name: package.display_name.clone(),
                        path: None,
                        size_bytes: 0,
                        file_count: 0,
                        is_directory: false,
                        package_step: Some(step),
                        windows_uninstaller: None,
                        identity_token: None,
                    });
                }
            }
        }

        let native_uninstallers = if self.platform.platform() == crate::platform::PlatformKind::Windows {
            discover_windows_uninstallers_for_spec(spec, self.platform.as_ref(), &registry_entries)
        } else {
            HashMap::new()
        };

        let mut candidates: Vec<Candidate> = Vec::new();
        if !has_windows_gui_package_manager {
            for app in &spec.apps {
                for (index, path) in app.paths.iter().enumerate() {
                    let dir_key = PlatformPath::comparison_key(
                        &PlatformPath::normalize_path(path),
                        true,
                    );
                    let native_step = native_uninstallers.get(&dir_key).cloned();
                    candidates.push(Candidate {
                        id: format!("app:{}:{index}", app.id),
                        kind: UninstallEntryKind::AppBundle,
                        tier: UninstallTier::App,
                        display_name: app.display_name.clone(),
                        path: path.clone(),
                        windows_uninstaller: native_step,
                    });
                }
            }
        }
        for binary in &spec.binaries {
            for (index, path) in binary.paths.iter().enumerate() {
                candidates.push(Candidate {
                    id: format!("bin:{}:{index}", binary.id),
                    kind: UninstallEntryKind::Binary,
                    tier: UninstallTier::App,
                    display_name: binary.display_name.clone(),
                    path: path.clone(),
                    windows_uninstaller: None,
                });
            }
        }
        for residue in &spec.residues {
            candidates.push(Candidate {
                id: format!("residue:{}", residue.id),
                kind: UninstallEntryKind::Residue,
                tier: UninstallTier::Residual,
                display_name: residue.display_name.clone(),
                path: residue.path.clone(),
                windows_uninstaller: None,
            });
        }
        for root in &spec.data_roots {
            candidates.push(Candidate {
                id: format!("root:{}", root.id),
                kind: UninstallEntryKind::Data,
                tier: root.tier,
                display_name: root.display_name.clone(),
                path: root.path.clone(),
                windows_uninstaller: None,
            });
        }
        let home = self.platform.home_directory();
        for rule in &profile.rules {
            if !rule.include_in_uninstall {
                continue;
            }
            let tier = match rule.category {
                ScanCategory::Cache | ScanCategory::Temporary | ScanCategory::Logs => {
                    if rule.recommendation == CleanupRecommendation::NotRecommended {
                        continue;
                    }
                    UninstallTier::Residual
                }
                ScanCategory::Sessions => UninstallTier::UserData,
                ScanCategory::ProtectedData => UninstallTier::Credentials,
                ScanCategory::Custom => continue,
            };
            let resolved_paths = rule.resolve_paths(&home, self.platform.as_ref());
            for (index, path) in resolved_paths.iter().enumerate() {
                let candidate_id = if resolved_paths.len() == 1 {
                    format!("rule:{}", rule.id)
                } else {
                    format!("rule:{}:{index}", rule.id)
                };
                candidates.push(Candidate {
                    id: candidate_id,
                    kind: UninstallEntryKind::Data,
                    tier,
                    display_name: rule.display_name.clone(),
                    path: path.clone(),
                    windows_uninstaller: None,
                });
            }
        }

        let mut protected_projects: BTreeSet<String> = BTreeSet::new();
        let mut protection_unreadable = false;
        if let Some(ref store) = self.project_protection {
            match store.load_uninstall_protected_paths() {
                Ok(paths) => protected_projects = paths,
                Err(_) => protection_unreadable = true,
            }
        }
        let protected_paths: Vec<String> = protected_projects
            .iter()
            .map(|p| PlatformPath::normalize(p))
            .collect();
        let case_insensitive = self.platform.paths_are_case_insensitive();

        let mut skipped: Vec<UninstallSkippedEntry> = Vec::new();
        let mut kept: Vec<(Candidate, FileIdentity)> = Vec::new();
        for candidate in candidates {
            if !allowed.contains(&candidate.tier) {
                continue;
            }
            if is_cancelled() {
                break;
            }
            let Ok(identity) = self.platform.identity(&candidate.path) else {
                continue;
            };
            let path_norm = PlatformPath::normalize_path(&candidate.path);
            let safety_check = self.safety_guard.validate_uninstall_target(&candidate.path);
            if let Some(reason) = safety_check.block_reason() {
                skipped.push(UninstallSkippedEntry {
                    display_name: candidate.display_name,
                    path: path_norm,
                    reason: reason.to_string(),
                    reason_message: safety_check.localized_reason().cloned(),
                });
                continue;
            }
            if let Some((reason, localized)) = Self::project_protection_reason_detail(
                candidate.tier,
                &path_norm,
                &protected_paths,
                case_insensitive,
            ) {
                skipped.push(UninstallSkippedEntry {
                    display_name: candidate.display_name,
                    path: path_norm,
                    reason,
                    reason_message: Some(localized),
                });
                continue;
            }
            kept.push((candidate, identity));
        }

        // 去重：父目录已在计划中时，丢弃其后代与重复路径（同路径时保留较低层级）。
        kept.sort_by(|lhs, rhs| {
            let l = PlatformPath::normalize_path(&lhs.0.path);
            let r = PlatformPath::normalize_path(&rhs.0.path);
            l.len()
                .cmp(&r.len())
                .then_with(|| lhs.0.tier.sort_rank().cmp(&rhs.0.tier.sort_rank()))
        });

        let mut kept_paths: Vec<String> = Vec::new();
        let mut entries: Vec<UninstallEntry> = Vec::new();
        for (candidate, identity) in kept {
            if is_cancelled() {
                break;
            }
            let path_norm = PlatformPath::normalize_path(&candidate.path);
            if kept_paths.iter().any(|existing| {
                PlatformPath::is_equal_or_descendant(&path_norm, existing, case_insensitive)
            }) {
                continue;
            }
            kept_paths.push(path_norm);
            let inspection = self.sizer.inspect(
                &candidate.path,
                InspectOptions {
                    safety_guard: None,
                    safety_profile: RuleSafetyProfile::Standard,
                    capture_snapshot: false,
                    continue_sizing_when_protected: false,
                    descendant_validator: None,
                    is_cancelled,
                },
            );
            let is_native = candidate.windows_uninstaller.is_some();
            entries.push(UninstallEntry {
                id: candidate.id,
                kind: candidate.kind,
                tier: candidate.tier,
                display_name: candidate.display_name,
                path: Some(candidate.path),
                size_bytes: inspection.as_ref().map(|i| i.size_bytes).unwrap_or(identity.size),
                file_count: inspection.as_ref().map(|i| i.file_count).unwrap_or(1),
                is_directory: inspection
                    .as_ref()
                    .map(|i| i.is_directory)
                    .unwrap_or(identity.kind == FileKind::Directory),
                package_step: None,
                windows_uninstaller: candidate.windows_uninstaller,
                identity_token: if is_native {
                    None
                } else {
                    Some(FileIdentityToken::from_identity(&identity))
                },
            });
        }

        entries.extend(package_entries);

        entries.sort_by(|lhs, rhs| {
            lhs.tier
                .sort_rank()
                .cmp(&rhs.tier.sort_rank())
                .then_with(|| rhs.size_bytes.cmp(&lhs.size_bytes))
                .then_with(|| lhs.id.cmp(&rhs.id))
        });

        let running_check = RunningCheck {
            app_paths: spec.app_paths(),
            process_names: spec.process_names(),
            excluded_app_paths: Self::other_app_paths_in(&effective_specs, client_id),
        };
        let mut blockers: Vec<UninstallBlocker> = Vec::new();
        if let Some(process) = RunningProcessMatcher::first_match(
            &self.process_lister.running_executables(),
            &running_check.app_paths,
            &running_check.process_names,
            case_insensitive,
            &running_check.excluded_app_paths,
        ) {
            blockers.push(UninstallBlocker::Running { process });
        }
        if protection_unreadable {
            blockers.push(UninstallBlocker::ProtectionUnreadable);
        }
        if entries.is_empty() {
            blockers.push(UninstallBlocker::NothingToUninstall);
        }

        let mut warnings: Vec<String> = Vec::new();
        let mut warning_messages: Vec<LocalizedMessage> = Vec::new();
        if !entries.is_empty() && !entries.iter().any(|e| e.tier == UninstallTier::App) {
            warnings.push("未检测到应用本体，仅会清理数据与残留".to_string());
            warning_messages.push(LocalizedMessage::new("core.uninstall.warn.noAppBinary"));
        }
        if entries.iter().any(UninstallEntry::is_native_uninstaller) {
            warnings.push(
                "将弹出应用官方卸载向导移除程序本体（不进入回收站）；缓存、残留与所选数据仍将安全移入回收站"
                    .to_string(),
            );
            warning_messages.push(LocalizedMessage::new(
                "core.uninstall.warn.windowsNativeUninstaller",
            ));
        }
        if entries.iter().any(UninstallEntry::is_package) {
            warnings.push("通过包管理器卸载的软件不会进入废纸篓，需要时可重新安装".to_string());
            warning_messages.push(LocalizedMessage::new("core.uninstall.warn.packageNoTrash"));
        }
        if user_data && !protected_projects.is_empty() {
            warnings.push("已设置受保护项目，涉及会话与用户数据的条目已被跳过".to_string());
            warning_messages.push(LocalizedMessage::new(
                "core.uninstall.warn.protectedProjectsSkipped",
            ));
        }
        if include_credentials {
            warnings.push("将移除配置、登录态与主数据库，重新使用需要重新登录并重新配置".to_string());
            warning_messages.push(LocalizedMessage::new(
                "core.uninstall.warn.credentialsRemoval",
            ));
        } else if user_data {
            warnings.push("聊天会话与用户数据将被移入废纸篓".to_string());
            warning_messages.push(LocalizedMessage::new("core.uninstall.warn.userDataTrash"));
        }
        let overlapping = self.overlapping_other_client_names(&entries, client_id, case_insensitive);
        if !overlapping.is_empty() {
            let joined_zh = overlapping.join("、");
            let joined_en = overlapping.join(", ");
            warnings.push(format!(
                "清理范围包含其他客户端的数据目录（{joined_zh}），继续将一并移除"
            ));
            warning_messages.push(LocalizedMessage::with_param(
                "core.uninstall.warn.overlappingClients",
                "clients",
                LocalizedParam::String(joined_en),
            ));
        }

        Ok(UninstallPlan {
            client_id: client_id.to_string(),
            client_name: profile.name.clone(),
            include_user_data: user_data,
            include_credentials,
            entries,
            skipped,
            blockers,
            warnings,
            warning_messages,
            running_check,
        })
    }

    fn other_app_paths_in(
        specs: &HashMap<String, ClientInstallSpec>,
        excluding_client_id: &str,
    ) -> Vec<PathBuf> {
        specs
            .values()
            .filter(|spec| spec.profile_id != excluding_client_id)
            .flat_map(ClientInstallSpec::app_paths)
            .collect()
    }

    fn overlapping_other_client_names(
        &self,
        entries: &[UninstallEntry],
        excluding_client_id: &str,
        case_insensitive: bool,
    ) -> Vec<String> {
        let entry_paths: Vec<String> = entries
            .iter()
            .filter_map(|e| e.path.as_deref().map(PlatformPath::normalize_path))
            .collect();
        if entry_paths.is_empty() {
            return Vec::new();
        }
        let mut affected: BTreeSet<String> = BTreeSet::new();
        for (other_id, other_spec) in &self.specs {
            if other_id == excluding_client_id {
                continue;
            }
            let Some(other_profile) = self.profiles.get(other_id) else {
                continue;
            };
            for other_root in &other_spec.data_roots {
                if !self.exists(&other_root.path) {
                    continue;
                }
                let other_path = PlatformPath::normalize_path(&other_root.path);
                if entry_paths.iter().any(|entry_path| {
                    PlatformPath::is_equal_or_descendant(&other_path, entry_path, case_insensitive)
                }) {
                    affected.insert(other_profile.name.clone());
                    break;
                }
            }
        }
        affected.into_iter().collect()
    }

    pub fn project_protection_reason_detail(
        tier: UninstallTier,
        path: &str,
        protected_paths: &[String],
        case_insensitive: bool,
    ) -> Option<(String, LocalizedMessage)> {
        if protected_paths.is_empty() {
            return None;
        }
        for project in protected_paths {
            if PlatformPath::is_equal_or_descendant(project, path, case_insensitive)
                || PlatformPath::is_equal_or_descendant(path, project, case_insensitive)
            {
                return Some((
                    "此条目属于受保护的项目，或包含该项目的数据".to_string(),
                    LocalizedMessage::new("core.projectProtected"),
                ));
            }
        }
        if matches!(tier, UninstallTier::UserData | UninstallTier::Credentials) {
            return Some((
                "已设置受保护项目；请先取消项目保护，或仅卸载应用本体与缓存".to_string(),
                LocalizedMessage::new("core.uninstall.protectedProjectTierSkipped"),
            ));
        }
        None
    }
}
