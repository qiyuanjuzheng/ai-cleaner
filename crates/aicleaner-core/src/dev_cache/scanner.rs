use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use crate::dev_cache::catalog::{DevCacheCandidateSpec, DevCacheCatalog};
use crate::dev_cache::models::{
    DevCacheActionKind, DevCacheItemStatus, DevCacheScanItem, DevCacheScope, DevCacheSnapshot,
};
use crate::models::{LocalizedMessage, RuleSafetyProfile};
use crate::platform::{
    FileKind, FileTimestamp, PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath,
    Principal,
};
use crate::process::{ProcessLaunching, SystemProcessLauncher};
use crate::safety::{FileCleanupSnapshot, SafetyGuard};
use crate::scan::{DirectorySizer, InspectOptions};
use crate::storage::{
    ExcludedItemMatcher, ExcludedItemStore, ProjectProtectionStore, RepoRootStore,
};
use crate::uninstall::{
    PackageManagerKind, PackageManagerRunner, RunningProcessListing, RunningProcessMatcher,
    SystemRunningProcessLister,
};
use crate::utilities::{generate_uuid_v4, CoreTextCompare};

/// Resolved scan entry bundling the public scan item with server-side execution metadata.
#[derive(Clone)]
pub struct DevCacheResolvedEntry {
    pub item: DevCacheScanItem,
    pub candidate: DevCacheCandidateSpec,
    pub resolved_executable: Option<PathBuf>,
    pub file_snapshot: Option<FileCleanupSnapshot>,
}

/// Complete developer cache scan output combining the public `DevCacheSnapshot` with
/// server-side resolved entries used for preview, execution, and path resolution.
#[derive(Clone)]
pub struct DevCacheScannedSnapshot {
    pub snapshot: DevCacheSnapshot,
    pub entries_by_id: HashMap<String, DevCacheResolvedEntry>,
}

/// Scans global developer tool caches and Cargo `target/` project build artifacts with
/// `SafetyGuard` validation, owner-verified CLI probing, running-process checks, and
/// `ProjectProtectionStore` enforcement (1:1 port of Swift `DevCacheScanner`).
#[derive(Clone)]
pub struct DevCacheScanner {
    pub platform: Arc<dyn PlatformAdapter>,
    pub safety_guard: SafetyGuard,
    pub sizer: DirectorySizer,
    pub repo_root_store: RepoRootStore,
    pub project_protection_store: ProjectProtectionStore,
    pub excluded_item_store: Option<ExcludedItemStore>,
    pub process_lister: Arc<dyn RunningProcessListing>,
    pub launcher: Arc<dyn ProcessLaunching>,
    pub executable_search_directories: Option<Vec<PathBuf>>,
}

impl DevCacheScanner {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        safety_guard: Option<SafetyGuard>,
        sizer: Option<DirectorySizer>,
        repo_root_store: Option<RepoRootStore>,
        project_protection_store: Option<ProjectProtectionStore>,
        excluded_item_store: Option<ExcludedItemStore>,
        process_lister: Option<Arc<dyn RunningProcessListing>>,
        launcher: Option<Arc<dyn ProcessLaunching>>,
        executable_search_directories: Option<Vec<PathBuf>>,
    ) -> Self {
        let resolved_guard = safety_guard
            .unwrap_or_else(|| SafetyGuard::new(Arc::clone(&platform), None, HashSet::new()));
        let resolved_sizer = sizer.unwrap_or_else(|| DirectorySizer::new(Arc::clone(&platform)));
        let data_dir = platform.user_data_directory();
        let resolved_repo_roots = repo_root_store.unwrap_or_else(|| {
            RepoRootStore::new(data_dir.join("repo-roots.json"), resolved_guard.clone())
        });
        let resolved_protection = project_protection_store
            .unwrap_or_else(|| ProjectProtectionStore::new(data_dir.join("protected-projects.json")));
        let resolved_launcher =
            launcher.unwrap_or_else(|| Arc::new(SystemProcessLauncher::new()));
        let resolved_lister = process_lister.unwrap_or_else(|| {
            Arc::new(SystemRunningProcessLister::new(
                platform.platform(),
                Some(Arc::clone(&resolved_launcher)),
            ))
        });

        Self {
            platform,
            safety_guard: resolved_guard,
            sizer: resolved_sizer,
            repo_root_store: resolved_repo_roots,
            project_protection_store: resolved_protection,
            excluded_item_store,
            process_lister: resolved_lister,
            launcher: resolved_launcher,
            executable_search_directories,
        }
    }

    pub fn scan(
        &self,
        now: Option<FileTimestamp>,
        is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    ) -> DevCacheScannedSnapshot {
        let now = now.unwrap_or_else(FileTimestamp::now);
        let global_candidates = DevCacheCatalog::resolve_global_candidates(
            &self.platform,
            &self.launcher,
            self.executable_search_directories.as_deref(),
        );
        let repo_roots = self.repo_root_store.load();
        let repo_root_paths: Vec<PathBuf> = repo_roots.iter().map(|r| r.path_buf()).collect();
        let cargo_target_candidates =
            DevCacheCatalog::discover_cargo_targets(&repo_root_paths, self.platform.as_ref());

        let mut candidates = global_candidates;
        candidates.extend(cargo_target_candidates);

        let running_executables = self.process_lister.running_executables();

        // Fail-closed: if the protection store cannot be read, treat all project build targets as protected.
        let (protected_path_variants, project_protection_unreadable) =
            match self.project_protection_store.load_uninstall_protected_paths() {
                Ok(raw_protected) => {
                    let mut variants = Vec::new();
                    for path in raw_protected {
                        let normalized = PlatformPath::normalize(&path);
                        let resolved = PlatformPath::normalize_path(
                            &self.platform.resolve_symlinks(Path::new(&path)),
                        );
                        variants.push(normalized.clone());
                        if resolved != normalized {
                            variants.push(resolved);
                        }
                    }
                    (variants, false)
                }
                Err(_) => (Vec::new(), true),
            };

        // Fail-closed: if the exclusion store cannot be read, treat all cache targets as excluded.
        let (excluded_matcher, exclusions_unreadable) = match &self.excluded_item_store {
            Some(store) => match store.load_checked() {
                Ok(records) => (
                    Some(ExcludedItemMatcher::from_records(
                        &records,
                        Some(self.platform.paths_are_case_insensitive()),
                    )),
                    false,
                ),
                Err(_) => (None, true),
            },
            None => (None, false),
        };

        let search_dirs = Self::trusted_search_directories(
            self.platform.as_ref(),
            self.executable_search_directories.as_deref(),
        );

        let resolved_entries: Vec<DevCacheResolvedEntry> = if candidates.is_empty() {
            Vec::new()
        } else {
            let worker_count = candidates.len().clamp(1, 8);
            let cursor = AtomicUsize::new(0);
            let slots: Mutex<Vec<Option<DevCacheResolvedEntry>>> =
                Mutex::new((0..candidates.len()).map(|_| None).collect());

            std::thread::scope(|scope| {
                for _ in 0..worker_count {
                    scope.spawn(|| {
                        while !is_cancelled() {
                            let idx = cursor.fetch_add(1, Ordering::Relaxed);
                            if idx >= candidates.len() {
                                break;
                            }
                            let entry = self.evaluate_candidate(
                                &candidates[idx],
                                &running_executables,
                                &protected_path_variants,
                                project_protection_unreadable,
                                excluded_matcher.as_ref(),
                                exclusions_unreadable,
                                &search_dirs,
                                is_cancelled,
                            );
                            slots.lock().unwrap()[idx] = entry;
                        }
                    });
                }
            });

            slots
                .into_inner()
                .unwrap()
                .into_iter()
                .flatten()
                .collect()
        };

        let items: Vec<DevCacheScanItem> = resolved_entries.iter().map(|e| e.item.clone()).collect();
        let mut entries_by_id = HashMap::with_capacity(resolved_entries.len());
        for entry in resolved_entries {
            entries_by_id.insert(entry.item.id.clone(), entry);
        }

        let mut total_bytes: i64 = 0;
        let mut ready_trash_bytes: i64 = 0;
        let mut ready_prune_total_bytes: i64 = 0;
        for item in &items {
            total_bytes += item.size_bytes;
            if item.status == DevCacheItemStatus::Ready {
                match item.action_kind {
                    DevCacheActionKind::TrashDirectory => ready_trash_bytes += item.size_bytes,
                    DevCacheActionKind::CliPrune => ready_prune_total_bytes += item.size_bytes,
                }
            }
        }

        let snapshot = DevCacheSnapshot {
            snapshot_id: generate_uuid_v4(),
            scanned_at: now,
            items,
            total_bytes: total_bytes.max(0),
            ready_trash_bytes: ready_trash_bytes.max(0),
            ready_prune_total_bytes: ready_prune_total_bytes.max(0),
            configured_repo_root_count: repo_roots.len(),
        };

        DevCacheScannedSnapshot {
            snapshot,
            entries_by_id,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn evaluate_candidate(
        &self,
        candidate: &DevCacheCandidateSpec,
        running_executables: &[String],
        protected_path_variants: &[String],
        project_protection_unreadable: bool,
        excluded_matcher: Option<&ExcludedItemMatcher>,
        exclusions_unreadable: bool,
        search_directories: &[PathBuf],
        is_cancelled: &dyn Fn() -> bool,
    ) -> Option<DevCacheResolvedEntry> {
        let size_is_estimate = candidate.action_kind == DevCacheActionKind::CliPrune;

        // 1. Validate raw environment override path.
        if let Some(ref raw_env_path) = candidate.raw_env_path {
            if !Self::is_safe_raw_env_path(raw_env_path) {
                let item = Self::make_item(
                    candidate,
                    raw_env_path.clone(),
                    0,
                    size_is_estimate,
                    DevCacheItemStatus::Protected,
                    Some("envPathProtected".to_string()),
                    Some(LocalizedMessage::new("devCache.reason.envPathProtected")),
                    None,
                );
                return Some(DevCacheResolvedEntry {
                    item,
                    candidate: candidate.clone(),
                    resolved_executable: None,
                    file_snapshot: None,
                });
            }
        }

        // 2. Validate candidate cache_path against SafetyGuard.
        let safety_decision = self
            .safety_guard
            .validate_target_with_profile(&candidate.cache_path, RuleSafetyProfile::DevCache);
        if !safety_decision.is_allowed() {
            let item = Self::make_item(
                candidate,
                PlatformPath::normalize_path(&candidate.cache_path),
                0,
                size_is_estimate,
                DevCacheItemStatus::Protected,
                Some("envPathProtected".to_string()),
                Some(
                    safety_decision
                        .localized_reason()
                        .cloned()
                        .unwrap_or_else(|| LocalizedMessage::new("devCache.reason.envPathProtected")),
                ),
                None,
            );
            return Some(DevCacheResolvedEntry {
                item,
                candidate: candidate.clone(),
                resolved_executable: None,
                file_snapshot: None,
            });
        }

        // 3. Probe trusted CLI executable for cliPrune tools.
        let resolved_executable = if candidate.action_kind == DevCacheActionKind::CliPrune {
            candidate.executable_name.as_deref().and_then(|name| {
                Self::resolve_trusted_command(name, &self.platform, Some(search_directories))
                    .map(|(exec, _)| exec)
            })
        } else {
            None
        };

        // 4. Check directory existence and apply inclusion rules.
        let directory_exists = matches!(
            self.platform.identity(&candidate.cache_path),
            Ok(id) if id.kind == FileKind::Directory
        );
        if !directory_exists {
            if candidate.action_kind != DevCacheActionKind::CliPrune
                || resolved_executable.is_none()
            {
                return None;
            }
            let item = Self::make_item(
                candidate,
                PlatformPath::normalize_path(&candidate.cache_path),
                0,
                true,
                DevCacheItemStatus::Empty,
                None,
                None,
                None,
            );
            return Some(DevCacheResolvedEntry {
                item,
                candidate: candidate.clone(),
                resolved_executable,
                file_snapshot: None,
            });
        }

        if !DevCacheCatalog::has_verified_custom_trash_layout(candidate, self.platform.as_ref()) {
            let item = Self::make_item(
                candidate,
                PlatformPath::normalize_path(&candidate.cache_path),
                0,
                false,
                DevCacheItemStatus::Protected,
                Some("unverifiedCacheLayout".to_string()),
                Some(LocalizedMessage::new("devCache.reason.unverifiedCacheLayout")),
                None,
            );
            return Some(DevCacheResolvedEntry {
                item,
                candidate: candidate.clone(),
                resolved_executable: None,
                file_snapshot: None,
            });
        }

        // 5. Inspect directory size and capture FileCleanupSnapshot for trashDirectory targets.
        let is_trash_target = candidate.action_kind == DevCacheActionKind::TrashDirectory;
        let inspection = self.sizer.inspect(
            &candidate.cache_path,
            InspectOptions {
                safety_guard: is_trash_target.then_some(&self.safety_guard),
                safety_profile: RuleSafetyProfile::DevCache,
                capture_snapshot: is_trash_target,
                continue_sizing_when_protected: false,
                descendant_validator: None,
                is_cancelled,
            },
        );

        let size_bytes = inspection.as_ref().map(|i| i.size_bytes).unwrap_or(0);
        let mut file_snapshot = if is_trash_target && size_bytes > 0 {
            inspection.as_ref().and_then(|i| i.cleanup_snapshot.clone())
        } else {
            None
        };

        // 6. Determine status.
        let (status, status_reason, status_message) = if is_trash_target
            && inspection
                .as_ref()
                .and_then(|i| i.protected_descendant_reason.as_ref())
                .is_some()
        {
            file_snapshot = None;
            (
                DevCacheItemStatus::Protected,
                Some("envPathProtected".to_string()),
                Some(LocalizedMessage::new("devCache.reason.envPathProtected")),
            )
        } else if exclusions_unreadable
            || excluded_matcher
                .is_some_and(|m| m.blocks_cleanup(&candidate.cache_path, true))
        {
            file_snapshot = None;
            (
                DevCacheItemStatus::Protected,
                Some("excluded".to_string()),
                Some(LocalizedMessage::new(if exclusions_unreadable {
                    "core.cleanup.exclusionStoreReadFailed"
                } else {
                    "devCache.reason.excluded"
                })),
            )
        } else if candidate.scope == DevCacheScope::ProjectBuild
            && self.is_project_protected(
                candidate,
                protected_path_variants,
                project_protection_unreadable,
            )
        {
            file_snapshot = None;
            (
                DevCacheItemStatus::Protected,
                Some("projectProtected".to_string()),
                Some(LocalizedMessage::new("devCache.reason.projectProtected")),
            )
        } else if size_bytes == 0 {
            file_snapshot = None;
            (DevCacheItemStatus::Empty, None, None)
        } else if RunningProcessMatcher::first_match(
            running_executables,
            &[],
            &candidate.process_names,
            self.platform.paths_are_case_insensitive(),
            &[],
        )
        .is_some()
        {
            (
                DevCacheItemStatus::RunningBlocked,
                Some("processRunning".to_string()),
                Some(LocalizedMessage::new("devCache.reason.processRunning")),
            )
        } else if candidate.action_kind == DevCacheActionKind::CliPrune
            && resolved_executable.is_none()
        {
            (
                DevCacheItemStatus::CliUnavailable,
                Some("cliNotFound".to_string()),
                Some(LocalizedMessage::new("devCache.reason.cliNotFound")),
            )
        } else {
            (DevCacheItemStatus::Ready, None, None)
        };

        let item = Self::make_item(
            candidate,
            PlatformPath::normalize_path(&candidate.cache_path),
            size_bytes,
            size_is_estimate,
            status,
            status_reason,
            status_message,
            file_snapshot.clone(),
        );
        Some(DevCacheResolvedEntry {
            item,
            candidate: candidate.clone(),
            resolved_executable,
            file_snapshot,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn make_item(
        candidate: &DevCacheCandidateSpec,
        cache_path: String,
        size_bytes: i64,
        size_is_estimate: bool,
        status: DevCacheItemStatus,
        status_reason: Option<String>,
        status_message: Option<LocalizedMessage>,
        file_snapshot: Option<FileCleanupSnapshot>,
    ) -> DevCacheScanItem {
        DevCacheScanItem {
            id: candidate.id.clone(),
            tool_id: candidate.tool_id,
            tool_name: candidate.tool_name.clone(),
            sub_label_key: candidate.sub_label_key.clone(),
            project_name: candidate.project_name.clone(),
            ecosystem: candidate.ecosystem,
            scope: candidate.scope,
            cache_path,
            size_bytes: size_bytes.max(0),
            size_is_estimate,
            action_kind: candidate.action_kind,
            command_preview: candidate.command_preview(),
            status,
            status_reason,
            status_message,
            file_snapshot,
        }
    }

    fn is_project_protected(
        &self,
        candidate: &DevCacheCandidateSpec,
        protected_path_variants: &[String],
        unreadable: bool,
    ) -> bool {
        if unreadable {
            return true;
        }
        if protected_path_variants.is_empty() {
            return false;
        }
        let ci = self.platform.paths_are_case_insensitive();
        let mut candidate_paths = vec![
            PlatformPath::normalize_path(&candidate.cache_path),
            PlatformPath::normalize_path(&self.platform.resolve_symlinks(&candidate.cache_path)),
        ];
        if let Some(ref project_root) = candidate.project_root_path {
            candidate_paths.push(PlatformPath::normalize_path(project_root));
            candidate_paths
                .push(PlatformPath::normalize_path(&self.platform.resolve_symlinks(project_root)));
        }
        for cand_path in &candidate_paths {
            for protected in protected_path_variants {
                if PlatformPath::is_equal_or_descendant(cand_path, protected, ci) {
                    return true;
                }
            }
        }
        false
    }

    // MARK: - Path Safety & Trusted Executable Resolution

    pub fn is_safe_raw_env_path(raw: &str) -> bool {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') || !PlatformPath::is_absolute(trimmed) {
            return false;
        }
        !trimmed
            .split(['/', '\\'])
            .filter(|s| !s.is_empty())
            .any(|seg| seg == "..")
    }

    pub fn trusted_search_directories(
        platform: &dyn PlatformAdapter,
        override_dirs: Option<&[PathBuf]>,
    ) -> Vec<PathBuf> {
        if let Some(dirs) = override_dirs {
            return dirs.to_vec();
        }
        let home = platform.home_directory();
        let mut directories = Vec::new();

        if platform.platform() == PlatformKind::Windows {
            let mut seen: HashSet<String> = HashSet::new();
            let mut append_unique = |path: PathBuf| {
                let key = PlatformPath::comparison_key(&PlatformPath::normalize_path(&path), true);
                if seen.insert(key) {
                    directories.push(path);
                }
            };
            if let Some(pnpm_home) = platform.environment_variable("PNPM_HOME") {
                if Self::is_safe_raw_env_path(&pnpm_home) {
                    append_unique(PathBuf::from(pnpm_home));
                }
            }
            let local_app_data = platform
                .environment_variable("LOCALAPPDATA")
                .filter(|v| Self::is_safe_raw_env_path(v))
                .map(PathBuf::from)
                .or_else(|| platform.resolve(PathPlaceholder::LocalAppData));
            if let Some(ref lad) = local_app_data {
                append_unique(lad.join("pnpm"));
                append_unique(lad.join("Programs").join("nodejs"));
                append_unique(lad.join("Microsoft").join("WinGet").join("Links"));
            }
            if let Some(pf) = platform.environment_variable("ProgramFiles") {
                if Self::is_safe_raw_env_path(&pf) {
                    append_unique(PathBuf::from(pf).join("nodejs"));
                }
            } else {
                append_unique(PathBuf::from(r"C:\Program Files\nodejs"));
            }
            if let Some(nvm_symlink) = platform.environment_variable("NVM_SYMLINK") {
                if Self::is_safe_raw_env_path(&nvm_symlink) {
                    append_unique(PathBuf::from(nvm_symlink));
                }
            }
            let app_data = platform
                .environment_variable("APPDATA")
                .filter(|v| Self::is_safe_raw_env_path(v))
                .map(PathBuf::from)
                .or_else(|| platform.resolve(PathPlaceholder::AppData));
            if let Some(ref ad) = app_data {
                append_unique(ad.join("npm"));
            }
            for rel in [
                ".cargo/bin",
                ".local/bin",
                ".volta/bin",
                ".bun/bin",
                "scoop/shims",
            ] {
                append_unique(home.join(rel));
            }
            append_unique(PathBuf::from(r"C:\ProgramData\chocolatey\bin"));
            for python_base in [
                local_app_data.as_ref().map(|d| d.join("Programs").join("Python")),
                app_data.as_ref().map(|d| d.join("Python")),
            ]
            .into_iter()
            .flatten()
            {
                if let Ok(mut versions) = platform.contents_of_directory(&python_base) {
                    versions.sort_by(|a, b| {
                        let la = PlatformPath::last_path_component(&PlatformPath::normalize_path(a));
                        let lb = PlatformPath::last_path_component(&PlatformPath::normalize_path(b));
                        CoreTextCompare::natural_cmp(&lb, &la)
                    });
                    for ver in versions {
                        append_unique(ver.join("Scripts"));
                    }
                }
            }
            return directories;
        }

        for sys in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/home/linuxbrew/.linuxbrew/bin",
            "/usr/bin",
        ] {
            directories.push(PathBuf::from(sys));
        }

        if let Some(pnpm_home) = platform.environment_variable("PNPM_HOME") {
            if Self::is_safe_raw_env_path(&pnpm_home) {
                directories.push(PathBuf::from(pnpm_home));
            }
        }

        for rel in [
            ".local/bin",
            ".cargo/bin",
            ".volta/bin",
            ".bun/bin",
            ".npm-global/bin",
            ".local/share/pnpm",
            "Library/pnpm",
            ".fnm/current/bin",
            ".local/share/fnm/current/bin",
            "Library/Application Support/fnm/current/bin",
        ] {
            directories.push(home.join(rel));
        }

        let nvm_versions = home.join(".nvm/versions/node");
        if let Ok(mut versions) = platform.contents_of_directory(&nvm_versions) {
            versions.sort_by(|a, b| {
                let la = PlatformPath::last_path_component(&PlatformPath::normalize_path(a));
                let lb = PlatformPath::last_path_component(&PlatformPath::normalize_path(b));
                CoreTextCompare::natural_cmp(&lb, &la)
            });
            for v in versions {
                directories.push(v.join("bin"));
            }
        }

        directories
    }

    pub fn resolve_trusted_command(
        name: &str,
        platform: &Arc<dyn PlatformAdapter>,
        search_directories: Option<&[PathBuf]>,
    ) -> Option<(PathBuf, Vec<String>)> {
        if let Some(exec) =
            Self::resolve_trusted_executable(name, platform.as_ref(), search_directories)
        {
            return Some((exec, Vec::new()));
        }
        if platform.platform() == PlatformKind::Windows && name == "pnpm" {
            let dirs = Self::trusted_search_directories(platform.as_ref(), search_directories);
            let runner = PackageManagerRunner::new(Arc::clone(platform), None, Some(dirs));
            return runner.resolve_command(PackageManagerKind::Pnpm);
        }
        None
    }

    pub fn resolve_trusted_executable(
        name: &str,
        platform: &dyn PlatformAdapter,
        search_directories: Option<&[PathBuf]>,
    ) -> Option<PathBuf> {
        if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
            return None;
        }
        let dirs = Self::trusted_search_directories(platform, search_directories);
        let candidate_name = if platform.platform() == PlatformKind::Windows {
            format!("{name}.exe")
        } else {
            name.to_string()
        };
        let current = platform.current_principal();

        for dir in dirs {
            let candidate = dir.join(&candidate_name);
            let resolved = platform.resolve_symlinks(&candidate);
            let Ok(identity) = platform.identity(&resolved) else {
                continue;
            };
            if identity.kind == FileKind::Regular
                && Self::is_trusted_owner(identity.owner.as_ref(), &current)
            {
                return Some(candidate);
            }
        }
        None
    }

    fn is_trusted_owner(owner: Option<&Principal>, current: &Principal) -> bool {
        let Some(owner) = owner else {
            return false;
        };
        if owner == current {
            return true;
        }
        match owner {
            Principal::Uid(0) => true,
            Principal::Sid(sid) => sid == "S-1-5-32-544" || sid == "S-1-5-18",
            _ => false,
        }
    }
}
