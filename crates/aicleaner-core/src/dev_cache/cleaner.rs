use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::dev_cache::catalog::{DevCacheCandidateSpec, DevCacheCatalog};
use crate::dev_cache::models::{
    DevCacheActionKind, DevCacheExecuteItemResult, DevCacheExecuteResult, DevCacheExecuteStatus,
    DevCachePreviewItem, DevCachePreviewResult, DevCacheScanItem, DevCacheScope, DevCacheToolID,
};
use crate::dev_cache::scanner::{DevCacheResolvedEntry, DevCacheScannedSnapshot, DevCacheScanner};
use crate::models::{LocalizedMessage, LocalizedParam, RuleSafetyProfile};
use crate::platform::{
    FileKind, FileTimestamp, PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath,
};
use crate::process::{ProcessLaunching, ProcessRunResult, SystemProcessLauncher};
use crate::safety::{PlatformTrashPerformer, SafetyGuard, TrashPerforming};
use crate::scan::{DirectorySizer, InspectOptions};
use crate::storage::{
    CleanupHistoryRecord, CleanupHistoryStore, CleanupOperationKind, ClientCleanupDelta,
    ExcludedItemMatcher, ExcludedItemStore, ProjectProtectionStore,
};
use crate::uninstall::{
    PackageManagerRunner, RunningProcessListing, RunningProcessMatcher, SystemRunningProcessLister,
};
use crate::utilities::CoreTextCompare;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevCacheCleanerError {
    UnknownSnapshot,
    InvalidItemIDs(Vec<String>),
}

impl fmt::Display for DevCacheCleanerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownSnapshot => write!(f, "Unknown dev cache snapshot"),
            Self::InvalidItemIDs(ids) => write!(f, "Invalid dev cache item IDs: {ids:?}"),
        }
    }
}

impl std::error::Error for DevCacheCleanerError {}

struct ProtectedProjectState {
    variants: Vec<String>,
    unreadable: bool,
}

struct ExclusionState {
    matcher: Option<ExcludedItemMatcher>,
    unreadable: bool,
}

/// Snapshot-bound preview and execution engine for developer tool caches and Cargo `target/`
/// build artifacts (1:1 port of Swift `DevCacheCleaner`).
#[derive(Clone)]
pub struct DevCacheCleaner {
    pub platform: Arc<dyn PlatformAdapter>,
    pub scanner: DevCacheScanner,
    pub safety_guard: SafetyGuard,
    pub trash_performer: Arc<dyn TrashPerforming>,
    pub sizer: DirectorySizer,
    pub launcher: Arc<dyn ProcessLaunching>,
    pub process_lister: Arc<dyn RunningProcessListing>,
    pub project_protection_store: ProjectProtectionStore,
    pub excluded_item_store: Option<ExcludedItemStore>,
    pub history_store: CleanupHistoryStore,
    pub executable_search_directories: Option<Vec<PathBuf>>,
    pub prune_timeout: Duration,
    pub prune_output_limit: usize,
}

impl DevCacheCleaner {
    pub const DEFAULT_PRUNE_TIMEOUT: Duration = Duration::from_secs(120);
    pub const DEFAULT_PRUNE_OUTPUT_LIMIT: usize = 64 * 1024;

    #[allow(clippy::too_many_arguments)]
    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        scanner: Option<DevCacheScanner>,
        safety_guard: Option<SafetyGuard>,
        trash_performer: Option<Arc<dyn TrashPerforming>>,
        sizer: Option<DirectorySizer>,
        launcher: Option<Arc<dyn ProcessLaunching>>,
        process_lister: Option<Arc<dyn RunningProcessListing>>,
        project_protection_store: Option<ProjectProtectionStore>,
        excluded_item_store: Option<ExcludedItemStore>,
        history_store: Option<CleanupHistoryStore>,
        executable_search_directories: Option<Vec<PathBuf>>,
        prune_timeout: Option<Duration>,
        prune_output_limit: Option<usize>,
    ) -> Self {
        let resolved_platform = scanner
            .as_ref()
            .map(|s| Arc::clone(&s.platform))
            .unwrap_or(platform);
        let resolved_guard = safety_guard
            .or_else(|| scanner.as_ref().map(|s| s.safety_guard.clone()))
            .unwrap_or_else(|| SafetyGuard::new(Arc::clone(&resolved_platform), None, HashSet::new()));
        let resolved_sizer = sizer
            .or_else(|| scanner.as_ref().map(|s| s.sizer.clone()))
            .unwrap_or_else(|| DirectorySizer::new(Arc::clone(&resolved_platform)));
        let resolved_launcher = launcher
            .or_else(|| scanner.as_ref().map(|s| Arc::clone(&s.launcher)))
            .unwrap_or_else(|| Arc::new(SystemProcessLauncher::new()));
        let resolved_lister = process_lister
            .or_else(|| scanner.as_ref().map(|s| Arc::clone(&s.process_lister)))
            .unwrap_or_else(|| {
                Arc::new(SystemRunningProcessLister::new(
                    resolved_platform.platform(),
                    Some(Arc::clone(&resolved_launcher)),
                ))
            });
        let data_dir = resolved_platform.user_data_directory();
        let resolved_protection = project_protection_store
            .or_else(|| scanner.as_ref().map(|s| s.project_protection_store.clone()))
            .unwrap_or_else(|| ProjectProtectionStore::new(data_dir.join("protected-projects.json")));
        let resolved_excluded = excluded_item_store
            .or_else(|| scanner.as_ref().and_then(|s| s.excluded_item_store.clone()));
        let resolved_search_dirs = executable_search_directories
            .or_else(|| scanner.as_ref().and_then(|s| s.executable_search_directories.clone()));
        let resolved_scanner = scanner.unwrap_or_else(|| {
            DevCacheScanner::new(
                Arc::clone(&resolved_platform),
                Some(resolved_guard.clone()),
                Some(resolved_sizer.clone()),
                None,
                Some(resolved_protection.clone()),
                resolved_excluded.clone(),
                Some(Arc::clone(&resolved_lister)),
                Some(Arc::clone(&resolved_launcher)),
                resolved_search_dirs.clone(),
            )
        });
        let resolved_performer = trash_performer
            .unwrap_or_else(|| Arc::new(PlatformTrashPerformer::new(Arc::clone(&resolved_platform))));
        let resolved_history = history_store
            .unwrap_or_else(|| CleanupHistoryStore::new(data_dir.join("cleanup-history.json")));

        Self {
            platform: resolved_platform,
            scanner: resolved_scanner,
            safety_guard: resolved_guard,
            trash_performer: resolved_performer,
            sizer: resolved_sizer,
            launcher: resolved_launcher,
            process_lister: resolved_lister,
            project_protection_store: resolved_protection,
            excluded_item_store: resolved_excluded,
            history_store: resolved_history,
            executable_search_directories: resolved_search_dirs,
            prune_timeout: prune_timeout.unwrap_or(Self::DEFAULT_PRUNE_TIMEOUT),
            prune_output_limit: prune_output_limit.unwrap_or(Self::DEFAULT_PRUNE_OUTPUT_LIMIT),
        }
    }

    // MARK: - Preview

    pub fn preview(
        &self,
        snapshot: &DevCacheScannedSnapshot,
        item_ids: &[String],
    ) -> Result<DevCachePreviewResult, DevCacheCleanerError> {
        let entries = self.validated_entries(item_ids, snapshot)?;
        let running_executables = self.process_lister.running_executables();
        let protected_state = self.load_protected_project_state();
        let exclusion_state = self.load_exclusion_state();
        let search_dirs = DevCacheScanner::trusted_search_directories(
            self.platform.as_ref(),
            self.executable_search_directories.as_deref(),
        );

        let mut executable_items = Vec::new();
        let mut blocked_items = Vec::new();
        let mut trash_bytes: i64 = 0;
        let mut prune_total_bytes: i64 = 0;

        for entry in entries {
            let item = &entry.item;
            let command_preview = item
                .command_preview
                .clone()
                .or_else(|| entry.candidate.command_preview());
            if let Some((reason, message)) = self.live_block_reason(
                entry,
                &running_executables,
                &protected_state,
                &exclusion_state,
                &search_dirs,
            ) {
                blocked_items.push(DevCachePreviewItem {
                    id: item.id.clone(),
                    tool_id: item.tool_id,
                    tool_name: item.tool_name.clone(),
                    sub_label_key: item.sub_label_key.clone(),
                    project_name: item.project_name.clone(),
                    ecosystem: item.ecosystem,
                    scope: item.scope,
                    cache_path: item.cache_path.clone(),
                    size_bytes: item.size_bytes,
                    size_is_estimate: item.size_is_estimate,
                    action_kind: item.action_kind,
                    command_preview,
                    blocked: true,
                    status_reason: Some(reason),
                    status_message: Some(message),
                });
            } else {
                executable_items.push(DevCachePreviewItem {
                    id: item.id.clone(),
                    tool_id: item.tool_id,
                    tool_name: item.tool_name.clone(),
                    sub_label_key: item.sub_label_key.clone(),
                    project_name: item.project_name.clone(),
                    ecosystem: item.ecosystem,
                    scope: item.scope,
                    cache_path: item.cache_path.clone(),
                    size_bytes: item.size_bytes,
                    size_is_estimate: item.size_is_estimate,
                    action_kind: item.action_kind,
                    command_preview,
                    blocked: false,
                    status_reason: None,
                    status_message: None,
                });
                match item.action_kind {
                    DevCacheActionKind::TrashDirectory => trash_bytes += item.size_bytes,
                    DevCacheActionKind::CliPrune => prune_total_bytes += item.size_bytes,
                }
            }
        }

        Ok(DevCachePreviewResult {
            snapshot_id: snapshot.snapshot.snapshot_id.clone(),
            executable_items,
            blocked_items,
            trash_bytes: trash_bytes.max(0),
            prune_total_bytes: prune_total_bytes.max(0),
        })
    }

    // MARK: - Execute

    pub fn execute(
        &self,
        snapshot: &DevCacheScannedSnapshot,
        item_ids: &[String],
    ) -> Result<(DevCacheExecuteResult, DevCacheScannedSnapshot), DevCacheCleanerError> {
        let entries = self.validated_entries(item_ids, snapshot)?;
        let running_executables = self.process_lister.running_executables();
        let protected_state = self.load_protected_project_state();
        let exclusion_state = self.load_exclusion_state();
        let search_dirs = DevCacheScanner::trusted_search_directories(
            self.platform.as_ref(),
            self.executable_search_directories.as_deref(),
        );

        let mut item_results = Vec::with_capacity(entries.len());
        let mut total_freed_bytes: i64 = 0;
        let mut succeeded_count = 0usize;
        let mut blocked_count = 0usize;
        let mut failed_count = 0usize;

        for entry in entries {
            let outcome = self.execute_entry(
                entry,
                &running_executables,
                &protected_state,
                &exclusion_state,
                &search_dirs,
            );
            match outcome.status {
                DevCacheExecuteStatus::Succeeded => {
                    succeeded_count += 1;
                    total_freed_bytes += outcome.freed_bytes;
                }
                DevCacheExecuteStatus::Blocked => blocked_count += 1,
                DevCacheExecuteStatus::Failed => failed_count += 1,
            }
            item_results.push(outcome);
        }

        let history_error = if succeeded_count > 0 {
            self.record_history(&item_results, total_freed_bytes, succeeded_count)
        } else {
            None
        };

        let refreshed = self.scanner.scan(None, &|| false);
        let execute_result = DevCacheExecuteResult {
            snapshot_id: snapshot.snapshot.snapshot_id.clone(),
            results: item_results,
            total_freed_bytes: total_freed_bytes.max(0),
            succeeded_count,
            blocked_count,
            failed_count,
            snapshot: refreshed.snapshot.clone(),
            history_error,
        };
        Ok((execute_result, refreshed))
    }

    // MARK: - Validation & Live Safety Checks

    fn validated_entries<'a>(
        &self,
        item_ids: &[String],
        snapshot: &'a DevCacheScannedSnapshot,
    ) -> Result<Vec<&'a DevCacheResolvedEntry>, DevCacheCleanerError> {
        if item_ids.is_empty() {
            return Err(DevCacheCleanerError::InvalidItemIDs(Vec::new()));
        }
        let mut seen = HashSet::new();
        let mut unique_ids = Vec::with_capacity(item_ids.len());
        for id in item_ids {
            if seen.insert(id.as_str()) {
                unique_ids.push(id.as_str());
            }
        }
        let mut unknown = Vec::new();
        let mut entries = Vec::with_capacity(unique_ids.len());
        for id in unique_ids {
            if let Some(entry) = snapshot.entries_by_id.get(id) {
                entries.push(entry);
            } else {
                unknown.push(id.to_string());
            }
        }
        if !unknown.is_empty() {
            return Err(DevCacheCleanerError::InvalidItemIDs(unknown));
        }
        Ok(entries)
    }

    fn load_protected_project_state(&self) -> ProtectedProjectState {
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
                ProtectedProjectState {
                    variants,
                    unreadable: false,
                }
            }
            Err(_) => ProtectedProjectState {
                variants: Vec::new(),
                unreadable: true,
            },
        }
    }

    fn is_project_protected(
        &self,
        candidate: &DevCacheCandidateSpec,
        state: &ProtectedProjectState,
    ) -> bool {
        if state.unreadable {
            return true;
        }
        if state.variants.is_empty() {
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
            for protected in &state.variants {
                if PlatformPath::is_equal_or_descendant(cand_path, protected, ci) {
                    return true;
                }
            }
        }
        false
    }

    fn load_exclusion_state(&self) -> ExclusionState {
        let Some(ref store) = self.excluded_item_store else {
            return ExclusionState {
                matcher: None,
                unreadable: false,
            };
        };
        match store.load_checked() {
            Ok(records) => ExclusionState {
                matcher: Some(ExcludedItemMatcher::from_records(
                    &records,
                    Some(self.platform.paths_are_case_insensitive()),
                )),
                unreadable: false,
            },
            Err(_) => ExclusionState {
                matcher: None,
                unreadable: true,
            },
        }
    }

    fn live_block_reason(
        &self,
        entry: &DevCacheResolvedEntry,
        running_executables: &[String],
        protected_state: &ProtectedProjectState,
        exclusion_state: &ExclusionState,
        search_directories: &[PathBuf],
    ) -> Option<(String, LocalizedMessage)> {
        let candidate = &entry.candidate;

        if exclusion_state.unreadable {
            return Some((
                "excluded".to_string(),
                LocalizedMessage::new("core.cleanup.exclusionStoreReadFailed"),
            ));
        }
        if exclusion_state
            .matcher
            .as_ref()
            .is_some_and(|m| m.blocks_cleanup(&candidate.cache_path, true))
        {
            return Some((
                "excluded".to_string(),
                LocalizedMessage::new("devCache.reason.excluded"),
            ));
        }
        if let Some(ref raw_env) = candidate.raw_env_path {
            if !DevCacheScanner::is_safe_raw_env_path(raw_env) {
                return Some((
                    "envPathProtected".to_string(),
                    LocalizedMessage::new("devCache.reason.envPathProtected"),
                ));
            }
        }

        let target_decision = self
            .safety_guard
            .validate_target_with_profile(&candidate.cache_path, RuleSafetyProfile::DevCache);
        if !target_decision.is_allowed() {
            return Some((
                "envPathProtected".to_string(),
                target_decision
                    .localized_reason()
                    .cloned()
                    .unwrap_or_else(|| LocalizedMessage::new("devCache.reason.envPathProtected")),
            ));
        }

        if candidate.action_kind == DevCacheActionKind::TrashDirectory {
            if !DevCacheCatalog::has_verified_custom_trash_layout(candidate, self.platform.as_ref())
            {
                return Some((
                    "unverifiedCacheLayout".to_string(),
                    LocalizedMessage::new("devCache.reason.unverifiedCacheLayout"),
                ));
            }
            let recursive_decision = self.safety_guard.validate_target_recursively_with_options(
                &candidate.cache_path,
                false,
                RuleSafetyProfile::DevCache,
                &|| false,
                None,
                None,
            );
            if !recursive_decision.is_allowed() {
                return Some((
                    "envPathProtected".to_string(),
                    recursive_decision
                        .localized_reason()
                        .cloned()
                        .unwrap_or_else(|| LocalizedMessage::new("devCache.reason.envPathProtected")),
                ));
            }
        }

        if candidate.scope == DevCacheScope::ProjectBuild
            && self.is_project_protected(candidate, protected_state)
        {
            return Some((
                "projectProtected".to_string(),
                LocalizedMessage::new("devCache.reason.projectProtected"),
            ));
        }

        if RunningProcessMatcher::first_match(
            running_executables,
            &[],
            &candidate.process_names,
            self.platform.paths_are_case_insensitive(),
            &[],
        )
        .is_some()
        {
            return Some((
                "processRunning".to_string(),
                LocalizedMessage::new("devCache.reason.processRunning"),
            ));
        }

        match candidate.action_kind {
            DevCacheActionKind::CliPrune => {
                let ok = candidate
                    .executable_name
                    .as_deref()
                    .filter(|_| !candidate.prune_arguments.is_empty())
                    .and_then(|name| {
                        DevCacheScanner::resolve_trusted_command(
                            name,
                            &self.platform,
                            Some(search_directories),
                        )
                    })
                    .is_some();
                if !ok {
                    return Some((
                        "cliNotFound".to_string(),
                        LocalizedMessage::new("devCache.reason.cliNotFound"),
                    ));
                }
            }
            DevCacheActionKind::TrashDirectory => {
                if entry.file_snapshot.is_none() {
                    return Some((
                        "snapshotStale".to_string(),
                        LocalizedMessage::new("devCache.reason.snapshotStale"),
                    ));
                }
            }
        }

        None
    }

    // MARK: - Per-Item Execution

    fn execute_entry(
        &self,
        entry: &DevCacheResolvedEntry,
        running_executables: &[String],
        protected_state: &ProtectedProjectState,
        exclusion_state: &ExclusionState,
        search_directories: &[PathBuf],
    ) -> DevCacheExecuteItemResult {
        let item = &entry.item;
        if let Some((reason, message)) = self.live_block_reason(
            entry,
            running_executables,
            protected_state,
            exclusion_state,
            search_directories,
        ) {
            return Self::make_result(
                item,
                DevCacheExecuteStatus::Blocked,
                item.size_bytes,
                item.size_bytes,
                0,
                Some(reason),
                None,
                Some(message),
            );
        }
        match entry.candidate.action_kind {
            DevCacheActionKind::TrashDirectory => self.execute_trash_directory(entry),
            DevCacheActionKind::CliPrune => self.execute_cli_prune(entry, search_directories),
        }
    }

    fn execute_trash_directory(&self, entry: &DevCacheResolvedEntry) -> DevCacheExecuteItemResult {
        let item = &entry.item;
        let candidate = &entry.candidate;
        let before_bytes = item.size_bytes;

        let snapshot_valid = entry.file_snapshot.as_ref().is_some_and(|snap| {
            snap.change_reason_detail(&candidate.cache_path, self.platform.as_ref())
                .is_none()
        });
        if !snapshot_valid {
            return Self::make_result(
                item,
                DevCacheExecuteStatus::Blocked,
                before_bytes,
                before_bytes,
                0,
                Some("snapshotStale".to_string()),
                None,
                Some(LocalizedMessage::new("devCache.reason.snapshotStale")),
            );
        }

        match self.trash_performer.trash_item(&candidate.cache_path) {
            Ok(_) => Self::make_result(
                item,
                DevCacheExecuteStatus::Succeeded,
                before_bytes,
                0,
                before_bytes,
                None,
                None,
                None,
            ),
            Err(err) => {
                let detail = err.to_string();
                Self::make_result(
                    item,
                    DevCacheExecuteStatus::Failed,
                    before_bytes,
                    before_bytes,
                    0,
                    Some("trashFailed".to_string()),
                    None,
                    Some(LocalizedMessage::with_param(
                        "devCache.reason.trashFailed",
                        "detail",
                        LocalizedParam::String(detail),
                    )),
                )
            }
        }
    }

    fn execute_cli_prune(
        &self,
        entry: &DevCacheResolvedEntry,
        search_directories: &[PathBuf],
    ) -> DevCacheExecuteItemResult {
        let item = &entry.item;
        let candidate = &entry.candidate;

        let command = candidate
            .executable_name
            .as_deref()
            .filter(|_| !candidate.prune_arguments.is_empty())
            .and_then(|name| {
                DevCacheScanner::resolve_trusted_command(
                    name,
                    &self.platform,
                    Some(search_directories),
                )
            });
        let Some((executable, leading_args)) = command else {
            return Self::make_result(
                item,
                DevCacheExecuteStatus::Blocked,
                item.size_bytes,
                item.size_bytes,
                0,
                Some("cliNotFound".to_string()),
                None,
                Some(LocalizedMessage::new("devCache.reason.cliNotFound")),
            );
        };

        let before_bytes = if matches!(
            self.platform.identity(&candidate.cache_path),
            Ok(id) if id.kind == FileKind::Directory
        ) {
            self.measure_directory_size(&candidate.cache_path)
                .unwrap_or(item.size_bytes)
        } else {
            0
        };

        let env = self.build_prune_environment(&executable, candidate, search_directories);
        let mut full_args = leading_args;
        full_args.extend(candidate.prune_arguments.iter().cloned());
        let Some(run_result) = self.launcher.run(
            &executable,
            &full_args,
            &env,
            self.prune_timeout,
            self.prune_output_limit,
        ) else {
            return Self::make_result(
                item,
                DevCacheExecuteStatus::Failed,
                before_bytes,
                before_bytes,
                0,
                Some("commandFailed".to_string()),
                None,
                Some(LocalizedMessage::new("devCache.reason.commandFailed")),
            );
        };

        let output_summary = Self::summarize_output(&run_result);
        if run_result.timed_out {
            return Self::make_result(
                item,
                DevCacheExecuteStatus::Failed,
                before_bytes,
                before_bytes,
                0,
                Some("commandTimedOut".to_string()),
                output_summary,
                Some(LocalizedMessage::new("devCache.reason.commandTimedOut")),
            );
        }
        if !run_result.succeeded() {
            return Self::make_result(
                item,
                DevCacheExecuteStatus::Failed,
                before_bytes,
                before_bytes,
                0,
                Some("commandFailed".to_string()),
                output_summary,
                Some(LocalizedMessage::new("devCache.reason.commandFailed")),
            );
        }

        let after_bytes = self.measure_directory_size(&candidate.cache_path).unwrap_or(0);
        let freed_bytes = (before_bytes - after_bytes).max(0);
        Self::make_result(
            item,
            DevCacheExecuteStatus::Succeeded,
            before_bytes,
            after_bytes,
            freed_bytes,
            None,
            output_summary,
            None,
        )
    }

    fn measure_directory_size(&self, path: &Path) -> Option<i64> {
        if !matches!(self.platform.identity(path), Ok(id) if id.kind == FileKind::Directory) {
            return None;
        }
        self.sizer
            .inspect(path, InspectOptions::default())
            .map(|i| i.size_bytes)
    }

    fn build_prune_environment(
        &self,
        executable: &Path,
        candidate: &DevCacheCandidateSpec,
        search_directories: &[PathBuf],
    ) -> BTreeMap<String, String> {
        let mut env = if self.platform.platform() == PlatformKind::Windows {
            let system_root = self
                .non_empty_env("SystemRoot")
                .unwrap_or_else(|| r"C:\Windows".to_string());
            let trimmed_root = system_root.strip_suffix('\\').unwrap_or(&system_root);
            let mut path_entries: Vec<String> = Vec::new();
            let mut seen_lower: HashSet<String> = HashSet::new();
            let mut append_unique = |raw: String| {
                if !raw.is_empty() && seen_lower.insert(raw.to_lowercase()) {
                    path_entries.push(raw);
                }
            };
            if let Some(parent) = executable.parent() {
                append_unique(PlatformPath::file_system_path(parent));
            }
            for dir in search_directories {
                append_unique(PlatformPath::file_system_path(dir));
            }
            append_unique(format!(r"{trimmed_root}\System32"));
            append_unique(trimmed_root.to_string());

            let mut e = BTreeMap::new();
            e.insert("PATH".to_string(), path_entries.join(";"));
            let user_profile = self
                .non_empty_env("USERPROFILE")
                .unwrap_or_else(|| PlatformPath::file_system_path(&self.platform.home_directory()));
            e.insert("USERPROFILE".to_string(), user_profile.clone());
            e.insert("HOME".to_string(), user_profile);
            e.insert("SystemRoot".to_string(), trimmed_root.to_string());
            e.insert(
                "PATHEXT".to_string(),
                self.non_empty_env("PATHEXT")
                    .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string()),
            );
            e.insert(
                "COMSPEC".to_string(),
                self.non_empty_env("COMSPEC")
                    .unwrap_or_else(|| format!(r"{trimmed_root}\System32\cmd.exe")),
            );
            e.insert("LANG".to_string(), "en_US.UTF-8".to_string());
            e.insert("CI".to_string(), "1".to_string());
            e.insert("NONINTERACTIVE".to_string(), "1".to_string());
            e.insert("NPM_CONFIG_UPDATE_NOTIFIER".to_string(), "false".to_string());
            e.insert("NPM_CONFIG_FUND".to_string(), "false".to_string());
            e.insert("NPM_CONFIG_AUDIT".to_string(), "false".to_string());
            if let Some(local_app_data) = self.non_empty_env("LOCALAPPDATA").or_else(|| {
                self.platform
                    .resolve(PathPlaceholder::LocalAppData)
                    .map(|p| PlatformPath::file_system_path(&p))
            }) {
                e.insert("LOCALAPPDATA".to_string(), local_app_data);
            }
            if let Some(app_data) = self.non_empty_env("APPDATA").or_else(|| {
                self.platform
                    .resolve(PathPlaceholder::AppData)
                    .map(|p| PlatformPath::file_system_path(&p))
            }) {
                e.insert("APPDATA".to_string(), app_data);
            }
            let fallback_temp = PlatformPath::file_system_path(&self.platform.temporary_roots().user);
            e.insert(
                "TEMP".to_string(),
                self.non_empty_env("TEMP").unwrap_or_else(|| fallback_temp.clone()),
            );
            e.insert(
                "TMP".to_string(),
                self.non_empty_env("TMP").unwrap_or(fallback_temp),
            );
            e
        } else {
            PackageManagerRunner::new(
                Arc::clone(&self.platform),
                Some(Arc::clone(&self.launcher)),
                Some(search_directories.to_vec()),
            )
            .environment_for(executable)
        };

        for key in &candidate.preserved_env_keys {
            if let Some(value) = self.non_empty_env(key) {
                env.insert(key.clone(), value);
            }
        }
        env
    }

    fn non_empty_env(&self, key: &str) -> Option<String> {
        let val = self.platform.environment_variable(key)?;
        let trimmed = val.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn make_result(
        item: &DevCacheScanItem,
        status: DevCacheExecuteStatus,
        before_bytes: i64,
        after_bytes: i64,
        freed_bytes: i64,
        status_reason: Option<String>,
        command_output_summary: Option<String>,
        message_detail: Option<LocalizedMessage>,
    ) -> DevCacheExecuteItemResult {
        DevCacheExecuteItemResult {
            id: item.id.clone(),
            tool_id: item.tool_id,
            tool_name: item.tool_name.clone(),
            sub_label_key: item.sub_label_key.clone(),
            project_name: item.project_name.clone(),
            action_kind: item.action_kind,
            status,
            before_bytes: before_bytes.max(0),
            after_bytes: after_bytes.max(0),
            freed_bytes: freed_bytes.max(0),
            status_reason,
            command_output_summary,
            message_detail,
        }
    }

    fn summarize_output(result: &ProcessRunResult) -> Option<String> {
        let raw = if result.succeeded() {
            if result.standard_output.is_empty() {
                &result.standard_error
            } else {
                &result.standard_output
            }
        } else if result.standard_error.is_empty() {
            &result.standard_output
        } else {
            &result.standard_error
        };
        let lines: Vec<&str> = raw
            .lines()
            .map(|l| l.trim_matches([' ', '\t', '\r']))
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            return None;
        }
        let start = lines.len().saturating_sub(3);
        let joined = lines[start..].join(" | ");
        Some(joined.chars().take(400).collect())
    }

    fn record_history(
        &self,
        item_results: &[DevCacheExecuteItemResult],
        total_freed_bytes: i64,
        succeeded_count: usize,
    ) -> Option<String> {
        let succeeded: Vec<&DevCacheExecuteItemResult> = item_results
            .iter()
            .filter(|r| r.status == DevCacheExecuteStatus::Succeeded)
            .collect();
        if succeeded.is_empty() {
            return None;
        }

        let mut by_tool: HashMap<DevCacheToolID, (String, i64, usize)> = HashMap::new();
        for item in &succeeded {
            let entry = by_tool
                .entry(item.tool_id)
                .or_insert_with(|| (item.tool_name.clone(), 0, 0));
            entry.1 += item.freed_bytes;
            entry.2 += 1;
        }
        let mut client_breakdown: Vec<ClientCleanupDelta> = by_tool
            .into_iter()
            .map(|(tool_id, (tool_name, freed_bytes, item_count))| ClientCleanupDelta {
                client_id: format!("devcache:{}", tool_id.as_str()),
                client_name: tool_name,
                freed_bytes,
                item_count,
            })
            .collect();
        client_breakdown.sort_by(|lhs, rhs| {
            rhs.freed_bytes
                .cmp(&lhs.freed_bytes)
                .then_with(|| CoreTextCompare::case_insensitive_cmp(&lhs.client_name, &rhs.client_name))
        });

        let mut sorted_succeeded = succeeded;
        sorted_succeeded.sort_by(|a, b| b.freed_bytes.cmp(&a.freed_bytes));
        let sample_item_names: Vec<String> = sorted_succeeded
            .into_iter()
            .take(3)
            .map(|item| {
                if let Some(ref project) = item.project_name {
                    if !project.is_empty() {
                        return format!("{} ({project})", item.tool_name);
                    }
                }
                if let Some(ref sub) = item.sub_label_key {
                    if !sub.is_empty() {
                        return format!("{} ({sub})", item.tool_name);
                    }
                }
                item.tool_name.clone()
            })
            .collect();

        let record = CleanupHistoryRecord::new(
            FileTimestamp::now(),
            total_freed_bytes,
            succeeded_count,
            client_breakdown,
            Vec::new(),
            sample_item_names,
            Some(CleanupOperationKind::DevCache),
            None,
        );

        match self.history_store.append(record) {
            Ok(_) => None,
            Err(err) => {
                let message = err.to_string();
                eprintln!("aicleaner-core: failed to record devCache history: {message}");
                Some(message)
            }
        }
    }
}
