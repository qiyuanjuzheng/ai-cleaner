use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};

use crate::models::{
    CleanableItem, CleanupRecommendation, GitWorktreeInfo, LocalizedMessage, LocalizedParam,
    ScanCategory, ScanTargetMode,
};
use crate::platform::{
    FileKind, FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformPath, Principal,
};
use crate::rules::{AIClientProfile, BuiltInClientRules, ScanRule};
use crate::safety::SafetyGuard;
use crate::scan::activity_guard::{SessionActivityGuard, SessionActivityVerdict};
use crate::scan::progress::{
    ScanClientDetectionState, ScanProgressClient, ScanProgressEmitter, ScanProgressHandler,
    ScanStage,
};
use crate::scan::project::{ProjectSpaceIndex, ProjectSpaceResolution};
use crate::scan::query::ScanItemSort;
use crate::scan::report::{ClientScanSummary, ScanReport};
use crate::scan::session_metadata::{
    file_name_str, ClientSessionIndex, SessionItemMetadata, SessionMetadataReader,
};
use crate::scan::sizer::{DirectorySizer, InspectOptions, PathInspectionResult};
use crate::scan::temp_scanner::{OwnerResolverFn, TempDirectoryScanResult, TempDirectoryScanner};
use crate::scan::worktree::{DefaultWorktreeScanHook, GitWorktreeService};
use crate::storage::{ExcludedItemMatcher, ExcludedItemRecord, RepoRoot};
use crate::utilities::CoreTextCompare;

/// Result returned by `WorktreeScanHook::scan_repo_worktrees` (populated by Phase 3 `RepoWorktreeScanner`).
#[derive(Debug, Clone, Default)]
pub struct RepoWorktreeScanResult {
    pub items_by_client: HashMap<String, Vec<CleanableItem>>,
    pub skipped_by_client: HashMap<String, usize>,
    pub generic_profile: Option<AIClientProfile>,
}

/// Extensible hook for Phase 3 Git worktree inspection, repository worktree discovery, and
/// Git-backed `ProjectSpaceIndex` construction.
pub trait WorktreeScanHook: Send + Sync {
    fn inspect_worktree(&self, _path: &Path, _check_dirty_status: bool) -> Option<GitWorktreeInfo> {
        None
    }

    fn may_contain_git_metadata(&self, _path: &Path) -> bool {
        false
    }

    #[allow(clippy::too_many_arguments)]
    fn scan_repo_worktrees(
        &self,
        _profiles: &[AIClientProfile],
        _workspace_hints: &HashSet<String>,
        _common_git_dir_hints: &HashSet<PathBuf>,
        _repo_roots: &[RepoRoot],
        _existing_items: &[CleanableItem],
        _exclusions: &ExcludedItemMatcher,
        _is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    ) -> RepoWorktreeScanResult {
        RepoWorktreeScanResult::default()
    }

    fn build_project_space_index(
        &self,
        items: &[CleanableItem],
        _repo_roots: &[RepoRoot],
        profiles: &[AIClientProfile],
        platform: &dyn PlatformAdapter,
        is_cancelled: &dyn Fn() -> bool,
    ) -> ProjectSpaceIndex {
        ProjectSpaceIndex::build_from_items(
            items,
            profiles,
            platform,
            is_cancelled,
            ProjectSpaceResolution::fallback_workspace,
        )
    }
}

/// Default no-op Git worktree hook used when Phase 3 `GitWorktreeService` / `RepoWorktreeScanner`
/// is not injected.
#[derive(Debug, Default)]
pub struct NoopWorktreeScanHook;

impl WorktreeScanHook for NoopWorktreeScanHook {}

/// Parameters for a single read-only scan invocation.
pub struct ScanRequest<'a> {
    pub repo_roots: &'a [RepoRoot],
    pub excluded_items: &'a [ExcludedItemRecord],
    pub now: Option<FileTimestamp>,
    pub on_progress: Option<ScanProgressHandler>,
    pub is_cancelled: &'a (dyn Fn() -> bool + Send + Sync),
}

impl Default for ScanRequest<'_> {
    fn default() -> Self {
        Self {
            repo_roots: &[],
            excluded_items: &[],
            now: None,
            on_progress: None,
            is_cancelled: &|| false,
        }
    }
}

/// 抽象只读扫描引擎执行器（1:1 port of Swift `ScanPerforming`）。
pub trait ScanPerforming: Send + Sync {
    fn home_directory(&self) -> &Path;
    fn safety_guard(&self) -> &SafetyGuard;
    fn scan_with_request(&self, request: ScanRequest<'_>) -> ScanReport;

    fn scan(&self) -> ScanReport {
        self.scan_with_request(ScanRequest::default())
    }

    fn scan_excluded(&self, excluded_items: &[ExcludedItemRecord]) -> ScanReport {
        self.scan_with_request(ScanRequest {
            excluded_items,
            ..ScanRequest::default()
        })
    }
}

/// 多客户端只读扫描引擎（1:1 port of Swift `ScanEngine`）：
/// - 严格只读，不修改任何目标目录内容；
/// - 有界并发扫描所有内置及插件 AI 客户端规则（2..=8 工作线程）；
/// - 分层扫描 `/private/tmp` 与系统用户临时目录；
/// - 结合 `SafetyGuard`、`SessionMetadataReader` 与 `SessionActivityGuard` 输出三档推荐分级与项目空间索引。
#[derive(Clone)]
pub struct ScanEngine {
    pub home_directory: PathBuf,
    pub built_in_profiles: Vec<AIClientProfile>,
    pub safety_guard: SafetyGuard,
    pub sizer: DirectorySizer,
    pub session_reader: SessionMetadataReader,
    pub stale_session_days: i64,
    pub temp_cooldown_hours: i64,
    pub system_temp_root: Option<PathBuf>,
    pub user_temp_root: Option<PathBuf>,
    pub platform: Arc<dyn PlatformAdapter>,
    pub current_principal: Principal,
    pub active_temp_directory_path: Option<String>,
    pub fixed_now: Option<FileTimestamp>,
    pub session_activity_guards: HashMap<String, Arc<dyn SessionActivityGuard>>,
    pub owner_resolver: Option<OwnerResolverFn>,
    pub worktree_hook: Arc<dyn WorktreeScanHook>,
}

impl ScanEngine {
    /// Creates a `ScanEngine` bound to `platform` and optional custom `home_directory`.
    /// When `home_directory` resolves to the real `platform.home_directory()`, enables OS temp scanning.
    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        home_directory: Option<PathBuf>,
        built_in_profiles: Option<Vec<AIClientProfile>>,
        safety_guard: Option<SafetyGuard>,
    ) -> Self {
        let home = home_directory.unwrap_or_else(|| platform.home_directory());
        let case_insensitive = platform.paths_are_case_insensitive();
        let is_real_user_home = PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&platform.resolve_symlinks(&home)),
            case_insensitive,
        ) == PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&platform.resolve_symlinks(&platform.home_directory())),
            case_insensitive,
        );
        let roots = is_real_user_home.then(|| platform.temporary_roots());
        let system_temp_root = roots.as_ref().and_then(|r| r.shared.clone());
        let user_temp_root = roots.as_ref().map(|r| r.user.clone());
        let active_temp = TempDirectoryScanner::resolve_active_temp_env(platform.as_ref());
        Self::with_temp_roots(
            platform,
            Some(home),
            built_in_profiles,
            safety_guard,
            system_temp_root,
            user_temp_root,
            active_temp,
        )
    }

    /// Creates a `ScanEngine` with explicit temp roots (pass `None` to disable temp scanning in sandboxes).
    pub fn with_temp_roots(
        platform: Arc<dyn PlatformAdapter>,
        home_directory: Option<PathBuf>,
        built_in_profiles: Option<Vec<AIClientProfile>>,
        safety_guard: Option<SafetyGuard>,
        system_temp_root: Option<PathBuf>,
        user_temp_root: Option<PathBuf>,
        active_temp_directory_path: Option<String>,
    ) -> Self {
        let base_platform = safety_guard
            .as_ref()
            .map(SafetyGuard::platform_arc)
            .unwrap_or(platform);
        let raw_home = home_directory.unwrap_or_else(|| base_platform.home_directory());
        let home_directory = PlatformPath::to_path_buf(&PlatformPath::normalize_path(&raw_home));
        let guard_to_use = safety_guard.unwrap_or_else(|| {
            SafetyGuard::new(
                Arc::clone(&base_platform),
                Some(home_directory.clone()),
                HashSet::new(),
            )
        });
        let profiles = built_in_profiles.unwrap_or_else(|| {
            BuiltInClientRules::profiles_for_with_home(
                base_platform.as_ref(),
                &home_directory,
                Some(&guard_to_use),
            )
        });
        let sizer = DirectorySizer::new(Arc::clone(&base_platform));
        let session_reader = SessionMetadataReader::new(Some(Arc::clone(&base_platform)));
        let current_principal = base_platform.current_principal();
        let git_service = GitWorktreeService::new(Arc::clone(&base_platform), None, None);
        let worktree_hook: Arc<dyn WorktreeScanHook> = Arc::new(DefaultWorktreeScanHook::new(
            home_directory.clone(),
            guard_to_use.clone(),
            sizer.clone(),
            git_service,
        ));

        Self {
            home_directory,
            built_in_profiles: profiles,
            safety_guard: guard_to_use,
            sizer,
            session_reader,
            stale_session_days: 14,
            temp_cooldown_hours: 24,
            system_temp_root: system_temp_root
                .map(|p| PlatformPath::to_path_buf(&PlatformPath::normalize_path(&p))),
            user_temp_root: user_temp_root
                .map(|p| PlatformPath::to_path_buf(&PlatformPath::normalize_path(&p))),
            platform: base_platform,
            current_principal,
            active_temp_directory_path,
            fixed_now: None,
            session_activity_guards: HashMap::new(),
            owner_resolver: None,
            worktree_hook,
        }
    }

    pub fn default_host() -> Self {
        Self::new(Arc::new(HostPlatformAdapter::new()), None, None, None)
    }

    pub fn with_stale_session_days(mut self, days: i64) -> Self {
        self.stale_session_days = days;
        self
    }

    pub fn with_temp_cooldown_hours(mut self, hours: i64) -> Self {
        self.temp_cooldown_hours = hours.max(1);
        self
    }

    pub fn with_fixed_now(mut self, now: Option<FileTimestamp>) -> Self {
        self.fixed_now = now;
        self
    }

    pub fn with_session_activity_guards(
        mut self,
        guards: HashMap<String, Arc<dyn SessionActivityGuard>>,
    ) -> Self {
        self.session_activity_guards = guards;
        self
    }

    pub fn with_owner_resolver(mut self, resolver: OwnerResolverFn) -> Self {
        self.owner_resolver = Some(resolver);
        self
    }

    pub fn with_worktree_hook(mut self, hook: Arc<dyn WorktreeScanHook>) -> Self {
        self.worktree_hook = hook;
        self
    }

    /// 根据客户端数量与 CPU 核心数计算有界并发工作线程数（2..=8，且不超过任务总数）。
    pub fn bounded_scan_concurrency(task_count: usize, processor_count: usize) -> usize {
        if task_count == 0 {
            return 0;
        }
        let cap = processor_count.clamp(2, 8);
        task_count.min(cap)
    }
}

impl ScanPerforming for ScanEngine {
    fn home_directory(&self) -> &Path {
        &self.home_directory
    }

    fn safety_guard(&self) -> &SafetyGuard {
        &self.safety_guard
    }

    fn scan_with_request(&self, request: ScanRequest<'_>) -> ScanReport {
        let reference_now = request
            .now
            .or(self.fixed_now)
            .unwrap_or_else(FileTimestamp::now);
        let excluded_matcher = ExcludedItemMatcher::from_records(
            request.excluded_items,
            Some(self.platform.paths_are_case_insensitive()),
        );
        let progress = request.on_progress.map(ScanProgressEmitter::default_interval);
        let should_discover_repo_worktrees =
            !self.built_in_profiles.is_empty() || !request.repo_roots.is_empty();

        // 1. 有界并发扫描所有内置/插件 AI 客户端
        if let Some(ref p) = progress {
            p.update_stage(ScanStage::ScanningClients);
        }

        let profiles = &self.built_in_profiles;
        let processors = std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(4);
        let worker_count = Self::bounded_scan_concurrency(profiles.len(), processors);
        let results_slot: Mutex<Vec<Option<ProfileScanOutcome>>> =
            Mutex::new((0..profiles.len()).map(|_| None).collect());
        let next_index = AtomicUsize::new(0);

        if worker_count > 0 {
            std::thread::scope(|scope| {
                for _ in 0..worker_count {
                    scope.spawn(|| {
                        while !(request.is_cancelled)() {
                            let idx = next_index.fetch_add(1, AtomicOrdering::Relaxed);
                            if idx >= profiles.len() {
                                break;
                            }
                            let outcome = self.scan_profile(
                                &profiles[idx],
                                reference_now,
                                &excluded_matcher,
                                progress.as_ref(),
                                should_discover_repo_worktrees,
                                request.is_cancelled,
                            );
                            let mut guard =
                                results_slot.lock().unwrap_or_else(|e| e.into_inner());
                            guard[idx] = Some(outcome);
                        }
                    });
                }
            });
        }

        let built_in_results: Vec<ProfileScanOutcome> = results_slot
            .into_inner()
            .unwrap_or_else(|e| e.into_inner())
            .into_iter()
            .flatten()
            .collect();

        // 2. 分层扫描系统临时目录
        if !(request.is_cancelled)() {
            if let Some(ref p) = progress {
                p.update_stage(ScanStage::AnalyzingCacheFiles);
            }
        }

        let temp_scan_result = if !(request.is_cancelled)()
            && (self.system_temp_root.is_some() || self.user_temp_root.is_some())
        {
            let mut temp_scanner = TempDirectoryScanner::new(self.safety_guard.clone())
                .with_cooldown_hours(self.temp_cooldown_hours)
                .with_current_principal(self.current_principal.clone())
                .with_active_temp_path(self.active_temp_directory_path.clone());
            if let Some(ref resolver) = self.owner_resolver {
                temp_scanner = temp_scanner.with_owner_resolver(Arc::clone(resolver));
            }
            temp_scanner.scan(
                self.system_temp_root.as_deref(),
                self.user_temp_root.as_deref(),
                profiles,
                reference_now,
                &excluded_matcher,
                request.is_cancelled,
            )
        } else {
            TempDirectoryScanResult::default()
        };

        // 2b. 仓库级 Worktree 扫描（Phase 3 hook）
        let mut repo_worktree_result = RepoWorktreeScanResult::default();
        if should_discover_repo_worktrees && !(request.is_cancelled)() {
            let mut workspace_hints: HashSet<String> = HashSet::new();
            let mut common_git_dir_hints: HashSet<PathBuf> = HashSet::new();
            let mut existing_items: Vec<CleanableItem> = Vec::new();
            for outcome in &built_in_results {
                workspace_hints.extend(outcome.workspace_hints.iter().cloned());
                common_git_dir_hints.extend(outcome.common_git_dir_hints.iter().cloned());
                existing_items.extend(outcome.summary.items.iter().cloned());
                existing_items.extend(outcome.summary.protected_items.iter().cloned());
            }
            for items in temp_scan_result.built_in_client_items.values() {
                existing_items.extend(items.iter().cloned());
            }
            if let Some(ref other) = temp_scan_result.other_ai_temp_summary {
                existing_items.extend(other.items.iter().cloned());
            }
            if let Some(ref unattr) = temp_scan_result.unattributed_temp_summary {
                existing_items.extend(unattr.items.iter().cloned());
            }
            repo_worktree_result = self.worktree_hook.scan_repo_worktrees(
                profiles,
                &workspace_hints,
                &common_git_dir_hints,
                request.repo_roots,
                &existing_items,
                &excluded_matcher,
                request.is_cancelled,
            );
        }

        let mut summaries: Vec<ClientScanSummary> = Vec::new();
        let mut detected_built_in_count = 0usize;
        let mut total_skipped_protected = temp_scan_result.skipped_protected_count;

        for outcome in built_in_results {
            let result = outcome.summary;
            let client_id = result.profile.id.clone();
            let extra_repo_items = repo_worktree_result
                .items_by_client
                .remove(&client_id)
                .unwrap_or_default();
            let has_extra_repo_items = !extra_repo_items.is_empty();
            let (extra_repo_cleanable, extra_repo_protected): (Vec<_>, Vec<_>) =
                extra_repo_items.into_iter().partition(CleanableItem::is_cleanable);

            let mut extra_items = temp_scan_result
                .built_in_client_items
                .get(&client_id)
                .cloned()
                .unwrap_or_default();
            extra_items.extend(extra_repo_cleanable);

            let skipped = result.skipped_protected_count
                + repo_worktree_result
                    .skipped_by_client
                    .get(&client_id)
                    .copied()
                    .unwrap_or(0);
            total_skipped_protected += skipped;

            let mut merged_items = result.items;
            if !extra_items.is_empty() {
                let ci = self.platform.paths_are_case_insensitive();
                let mut seen_paths: HashSet<String> = merged_items
                    .iter()
                    .map(|i| {
                        PlatformPath::comparison_key(
                            &PlatformPath::normalize_path(&self.platform.resolve_symlinks(&i.path)),
                            ci,
                        )
                    })
                    .collect();
                let added_items: Vec<CleanableItem> = extra_items
                    .into_iter()
                    .filter(|item| {
                        seen_paths.insert(PlatformPath::comparison_key(
                            &PlatformPath::normalize_path(
                                &self.platform.resolve_symlinks(&item.path),
                            ),
                            ci,
                        ))
                    })
                    .collect();
                if let Some(ref p) = progress {
                    let added_files: usize = added_items.iter().map(|i| i.file_count).sum();
                    let added_bytes: i64 = added_items.iter().map(|i| i.size_bytes).sum();
                    p.add_scan_stats(added_files, added_bytes);
                }
                merged_items.extend(added_items);
                merged_items = ScanItemSort::SizeDescending.sort_items(&merged_items);
            }

            let mut merged_protected = result.protected_items;
            merged_protected.extend(extra_repo_protected);

            let merged_summary =
                ClientScanSummary::new(result.profile, merged_items, merged_protected, skipped);
            if !merged_summary.items.is_empty() || !merged_summary.protected_items.is_empty() {
                detected_built_in_count += 1;
                if let Some(ref p) = progress {
                    p.measure_client(
                        &merged_summary.profile.id,
                        &merged_summary.profile.name,
                        &merged_summary.profile.symbol_name,
                        &merged_summary.profile.accent_token,
                        merged_summary.profile.kind,
                        merged_summary.total_size_bytes,
                        merged_summary.items.len(),
                        has_extra_repo_items,
                    );
                }
                summaries.push(merged_summary);
            } else if let Some(ref p) = progress {
                p.measure_client(
                    &merged_summary.profile.id,
                    &merged_summary.profile.name,
                    &merged_summary.profile.symbol_name,
                    &merged_summary.profile.accent_token,
                    merged_summary.profile.kind,
                    merged_summary.total_size_bytes,
                    merged_summary.items.len(),
                    has_extra_repo_items,
                );
            }
        }

        summaries.sort_by(ScanReport::compare_built_in_summaries);

        // 3. 追加系统临时目录独立分组
        for temp_summary in [
            temp_scan_result.other_ai_temp_summary,
            temp_scan_result.unattributed_temp_summary,
        ]
        .into_iter()
        .flatten()
        {
            if let Some(ref p) = progress {
                let group_files: usize = temp_summary.items.iter().map(|i| i.file_count).sum();
                let group_bytes: i64 = temp_summary.items.iter().map(|i| i.size_bytes).sum();
                p.add_scan_stats(group_files, group_bytes);
                p.measure_client(
                    &temp_summary.profile.id,
                    &temp_summary.profile.name,
                    &temp_summary.profile.symbol_name,
                    &temp_summary.profile.accent_token,
                    temp_summary.profile.kind,
                    temp_summary.total_size_bytes,
                    temp_summary.items.len(),
                    true,
                );
            }
            summaries.push(temp_summary);
        }

        // 3b. 追加通用 Worktree 分组（若存在）
        if let Some(generic_profile) = repo_worktree_result.generic_profile {
            let generic_items = repo_worktree_result
                .items_by_client
                .remove(&generic_profile.id)
                .unwrap_or_default();
            let generic_skipped = repo_worktree_result
                .skipped_by_client
                .get(&generic_profile.id)
                .copied()
                .unwrap_or(0);
            total_skipped_protected += generic_skipped;
            if !generic_items.is_empty() {
                let (cleanable, protected): (Vec<_>, Vec<_>) =
                    generic_items.into_iter().partition(CleanableItem::is_cleanable);
                if let Some(ref p) = progress {
                    let files: usize = cleanable.iter().map(|i| i.file_count).sum();
                    let bytes: i64 = cleanable.iter().map(|i| i.size_bytes).sum();
                    p.add_scan_stats(files, bytes);
                }
                summaries.push(ClientScanSummary::new(
                    generic_profile,
                    cleanable,
                    protected,
                    generic_skipped,
                ));
            }
        }

        // 4. 构建项目空间归属索引、过滤排除项并生成最终报告
        if !(request.is_cancelled)() {
            if let Some(ref p) = progress {
                p.update_stage(ScanStage::TallyingCleanableSpace);
            }
        }

        let project_space_index = if !(request.is_cancelled)() {
            let raw_items: Vec<CleanableItem> = summaries
                .iter()
                .flat_map(ClientScanSummary::all_displayed_items)
                .cloned()
                .collect();
            self.worktree_hook.build_project_space_index(
                &raw_items,
                request.repo_roots,
                profiles,
                self.platform.as_ref(),
                request.is_cancelled,
            )
        } else {
            ProjectSpaceIndex::empty()
        };

        let report = ScanReport::new(
            reference_now,
            summaries,
            self.built_in_profiles.len(),
            detected_built_in_count,
            total_skipped_protected,
            None,
        )
        .with_project_space_index(project_space_index)
        .filtering_excluded_records(request.excluded_items, None, Some(self.platform.as_ref()));

        if !(request.is_cancelled)() {
            if let Some(ref p) = progress {
                p.flush();
            }
        }

        report
    }
}

struct ProfileScanOutcome {
    summary: ClientScanSummary,
    workspace_hints: HashSet<String>,
    common_git_dir_hints: HashSet<PathBuf>,
}

struct TaskWorkspaceCandidate {
    path: PathBuf,
    parent_folder_name: Option<String>,
}

impl ScanEngine {
    fn scan_profile(
        &self,
        profile: &AIClientProfile,
        reference_now: FileTimestamp,
        user_exclusions: &ExcludedItemMatcher,
        progress: Option<&ScanProgressEmitter>,
        collect_workspace_hints: bool,
        is_cancelled: &dyn Fn() -> bool,
    ) -> ProfileScanOutcome {
        let mut common_git_dir_hints: HashSet<PathBuf> = HashSet::new();
        let mut discovered_items: Vec<CleanableItem> = Vec::new();
        let mut protected_items: Vec<CleanableItem> = Vec::new();
        let path_dedup_key = |p: &Path| {
            PlatformPath::comparison_key(
                &PlatformPath::normalize_path(p),
                self.platform.paths_are_case_insensitive(),
            )
        };
        let mut seen_cleanable_paths: HashSet<String> = HashSet::new();
        let mut seen_protected_paths: HashSet<String> = HashSet::new();
        let mut skipped_protected_count = 0usize;
        let mut has_detected_client = false;

        let mut session_index = if is_cancelled() {
            ClientSessionIndex::new()
        } else {
            self.session_reader.load_client_session_index(
                profile.session_index_adapter.as_deref(),
                &self.home_directory,
                &self.safety_guard,
                is_cancelled,
            )
        };

        let ordered_rules = Self::prioritized_rules_for_session_association(&profile.rules);
        let empty_matcher = ExcludedItemMatcher::from_records(&[], None);

        for rule in ordered_rules {
            if is_cancelled() {
                break;
            }
            let is_project_rule = rule.category == ScanCategory::Sessions
                || rule
                    .session_metadata
                    .as_ref()
                    .is_some_and(crate::rules::SessionMetadataRule::associates_exact_artifacts);
            let excluded_matcher = if is_project_rule {
                &empty_matcher
            } else {
                user_exclusions
            };
            let is_protected_rule = rule.category == ScanCategory::ProtectedData
                && rule.recommendation == CleanupRecommendation::NotRecommended;
            let resolved_target_urls =
                rule.resolve_paths(&self.home_directory, self.platform.as_ref());

            for target_url in resolved_target_urls {
                if is_cancelled() {
                    break;
                }
                // Defense-in-depth for plugin rules (including wildcard expansions):
                // re-validate each expanded path against `validate_plugin_rule_target`.
                if rule.from_plugin
                    && !is_protected_rule
                    && !self
                        .safety_guard
                        .validate_plugin_rule_target(&target_url, rule.mode, rule.safety_profile)
                        .is_allowed()
                {
                    skipped_protected_count += 1;
                    continue;
                }
                let Ok(target_identity) = self.platform.identity(&target_url) else {
                    continue;
                };
                let is_directory = target_identity.kind == FileKind::Directory;

                if !has_detected_client {
                    has_detected_client = true;
                    if let Some(p) = progress {
                        p.detect_client(ScanProgressClient {
                            id: profile.id.clone(),
                            name: profile.name.clone(),
                            symbol_name: profile.symbol_name.clone(),
                            accent_token: profile.accent_token.clone(),
                            kind: profile.kind,
                            state: ScanClientDetectionState::Detecting,
                            cleanable_bytes: 0,
                            item_count: 0,
                            measured_seq: None,
                        });
                    }
                }

                if excluded_matcher.is_excluded_path(&target_url) {
                    continue;
                }

                // 统计「不建议清理」条目的占用，并判断是否允许风险覆盖
                if rule.recommendation == CleanupRecommendation::NotRecommended {
                    let Some((inspection, hard_decision)) = DirectorySizer::inspect_for_override(
                        &target_url,
                        &self.safety_guard,
                        is_cancelled,
                    ) else {
                        continue;
                    };
                    if is_cancelled() {
                        break;
                    }
                    if hard_decision.is_allowed()
                        && inspection.is_directory
                        && inspection.file_count == 0
                        && inspection.size_bytes == 0
                    {
                        continue;
                    }
                    let canonical_path = path_dedup_key(&target_url);
                    if !seen_protected_paths.insert(canonical_path) {
                        continue;
                    }

                    let mut item = CleanableItem::new(
                        &profile.id,
                        &profile.name,
                        &rule.id,
                        &rule.display_name,
                        file_name_str(&target_url),
                        target_url,
                        ScanCategory::ProtectedData,
                        Some(CleanupRecommendation::NotRecommended),
                        &rule.explanation,
                        inspection.size_bytes,
                        inspection.file_count,
                        inspection.modified_at,
                        inspection.is_directory,
                    );
                    if let Some(reason) = hard_decision.block_reason() {
                        item.hard_protection_reason = Some(reason.to_string());
                        item.safety_note = reason.to_string();
                        if let Some(loc) = hard_decision.localized_reason() {
                            item.hard_protection_message = Some(loc.clone());
                            item.safety_note_message = Some(loc.clone());
                        }
                    } else {
                        item.cleanup_snapshot = inspection.cleanup_snapshot;
                    }
                    protected_items.push(item);
                    continue;
                }

                match rule.mode {
                    ScanTargetMode::Directory => {
                        let base_check = self.safety_guard.validate_target(&target_url);
                        if !base_check.is_allowed() {
                            skipped_protected_count += 1;
                            continue;
                        }
                        let Some(inspection) = self.sizer.inspect(
                            &target_url,
                            InspectOptions {
                                safety_guard: Some(&self.safety_guard),
                                capture_snapshot: true,
                                is_cancelled,
                                ..InspectOptions::default()
                            },
                        ) else {
                            continue;
                        };
                        if is_cancelled() {
                            break;
                        }
                        if inspection.protected_descendant_reason.is_some() {
                            skipped_protected_count += 1;
                            continue;
                        }
                        if inspection.is_directory
                            && inspection.file_count == 0
                            && inspection.size_bytes == 0
                        {
                            continue;
                        }
                        let canonical_path = path_dedup_key(&target_url);
                        if !seen_cleanable_paths.insert(canonical_path) {
                            continue;
                        }

                        let (rec, note, req_individual, note_msg) = self.resolve_recommendation(
                            rule,
                            &target_url,
                            inspection.modified_at,
                            reference_now,
                        );
                        let mut item = CleanableItem::new(
                            &profile.id,
                            &profile.name,
                            &rule.id,
                            &rule.display_name,
                            file_name_str(&target_url),
                            target_url.clone(),
                            rule.category,
                            Some(rec),
                            note,
                            inspection.size_bytes,
                            inspection.file_count,
                            inspection.modified_at,
                            inspection.is_directory,
                        );
                        item.requires_individual_selection = req_individual;
                        item.cleanup_snapshot = inspection.cleanup_snapshot;
                        item.safety_note_message = note_msg;
                        discovered_items.push(item);
                        if !user_exclusions.is_excluded_path(&target_url) {
                            if let Some(p) = progress {
                                p.add_scan_stats(inspection.file_count, inspection.size_bytes);
                            }
                        }
                    }

                    ScanTargetMode::Children => {
                        if !self
                            .safety_guard
                            .validate_built_in_container(&target_url)
                            .is_allowed()
                        {
                            skipped_protected_count += 1;
                            continue;
                        }

                        if !is_directory {
                            if !self.safety_guard.validate_target(&target_url).is_allowed() {
                                skipped_protected_count += 1;
                                continue;
                            }
                            let Some(inspection) = self.sizer.inspect(
                                &target_url,
                                InspectOptions {
                                    safety_guard: Some(&self.safety_guard),
                                    capture_snapshot: true,
                                    is_cancelled,
                                    ..InspectOptions::default()
                                },
                            ) else {
                                skipped_protected_count += 1;
                                continue;
                            };
                            let canonical_path = path_dedup_key(&target_url);
                            if !seen_cleanable_paths.insert(canonical_path) {
                                continue;
                            }
                            let (rec, note, req_individual, note_msg) = self
                                .resolve_recommendation(
                                    rule,
                                    &target_url,
                                    inspection.modified_at,
                                    reference_now,
                                );
                            let fname = file_name_str(&target_url);
                            let dname = if rule.display_name.is_empty() {
                                fname.clone()
                            } else {
                                rule.display_name.clone()
                            };
                            let mut item = CleanableItem::new(
                                &profile.id,
                                &profile.name,
                                &rule.id,
                                dname,
                                fname,
                                target_url.clone(),
                                rule.category,
                                Some(rec),
                                note,
                                inspection.size_bytes,
                                inspection.file_count,
                                inspection.modified_at,
                                false,
                            );
                            item.requires_individual_selection = req_individual;
                            item.cleanup_snapshot = inspection.cleanup_snapshot;
                            item.safety_note_message = note_msg;
                            discovered_items.push(item);
                            if !user_exclusions.is_excluded_path(&target_url) {
                                if let Some(p) = progress {
                                    p.add_scan_stats(1, inspection.size_bytes);
                                }
                            }
                            continue;
                        }

                        let Ok(children) = self.platform.contents_of_directory(&target_url) else {
                            continue;
                        };
                        for child_url in children {
                            if is_cancelled() {
                                break;
                            }
                            let child_name = file_name_str(&child_url);
                            if child_name == ".DS_Store" || excluded_matcher.is_excluded_path(&child_url)
                            {
                                continue;
                            }
                            if !self.safety_guard.validate_target(&child_url).is_allowed() {
                                skipped_protected_count += 1;
                                continue;
                            }
                            let Some(inspection) = self.sizer.inspect(
                                &child_url,
                                InspectOptions {
                                    safety_guard: Some(&self.safety_guard),
                                    capture_snapshot: true,
                                    is_cancelled,
                                    ..InspectOptions::default()
                                },
                            ) else {
                                continue;
                            };
                            if is_cancelled() {
                                break;
                            }
                            if inspection.protected_descendant_reason.is_some() {
                                skipped_protected_count += 1;
                                continue;
                            }
                            if inspection.is_directory
                                && inspection.file_count == 0
                                && inspection.size_bytes == 0
                            {
                                continue;
                            }
                            let canonical_path = path_dedup_key(&child_url);
                            if !seen_cleanable_paths.insert(canonical_path.clone()) {
                                continue;
                            }

                            let metadata = if rule.category == ScanCategory::Sessions {
                                let m = self.session_reader.flat_session_metadata(
                                    &child_url,
                                    inspection.is_directory,
                                    rule.session_metadata.as_ref(),
                                    &session_index,
                                    rule.prompt_extraction.as_ref(),
                                );
                                session_index.register_scanned_session(&m);
                                m
                            } else {
                                let display = self.session_reader.session_artifact_metadata(
                                    &child_url,
                                    inspection.is_directory,
                                    rule,
                                    inspection.file_count,
                                    &session_index,
                                );
                                self.session_reader.exact_artifact_ownership(
                                    display,
                                    &child_url,
                                    inspection.is_directory,
                                    rule,
                                    &session_index,
                                )
                            };

                            if rule.category == ScanCategory::Sessions {
                                if let Some(activity_guard) =
                                    self.session_activity_guards.get(&profile.id)
                                {
                                    let verdict = activity_guard.evaluate_activity(
                                        &child_url,
                                        Some(inspection.modified_at),
                                        reference_now,
                                    );
                                    if verdict.is_active() {
                                        if !seen_protected_paths.insert(canonical_path) {
                                            continue;
                                        }
                                        protected_items.push(Self::make_guarded_active_session_item(
                                            profile,
                                            rule,
                                            &child_url,
                                            &metadata,
                                            &inspection,
                                            None,
                                            &verdict,
                                        ));
                                        continue;
                                    }
                                }
                            }

                            let (rec, note, req_individual, note_msg) = self
                                .resolve_recommendation(
                                    rule,
                                    &child_url,
                                    inspection.modified_at,
                                    reference_now,
                                );
                            let mut item = CleanableItem::new(
                                &profile.id,
                                &profile.name,
                                &rule.id,
                                &metadata.display_name,
                                child_name,
                                child_url.clone(),
                                rule.category,
                                Some(rec),
                                metadata.safety_note_override.unwrap_or(note),
                                inspection.size_bytes,
                                inspection.file_count,
                                inspection.modified_at,
                                inspection.is_directory,
                            );
                            item.requires_individual_selection = req_individual;
                            item.session_title = metadata.title;
                            item.session_project_name = metadata.project_name;
                            item.exact_session_id = metadata.exact_session_id;
                            item.project_evidence = metadata.project_evidence;
                            item.is_session_artifact = metadata.is_session_artifact;
                            item.cleanup_snapshot = inspection.cleanup_snapshot;
                            item.safety_note_message =
                                metadata.safety_note_override_message.or(note_msg);
                            discovered_items.push(item);
                            if !user_exclusions.is_excluded_path(&child_url) {
                                if let Some(p) = progress {
                                    p.add_scan_stats(inspection.file_count, inspection.size_bytes);
                                }
                            }
                        }
                    }

                    ScanTargetMode::ProjectSessions => {
                        if !self
                            .safety_guard
                            .validate_built_in_container(&target_url)
                            .is_allowed()
                            || !is_directory
                        {
                            skipped_protected_count += 1;
                            continue;
                        }
                        let Ok(project_dirs) = self.platform.contents_of_directory(&target_url)
                        else {
                            continue;
                        };
                        for project_dir_url in project_dirs {
                            if is_cancelled() {
                                break;
                            }
                            if excluded_matcher.is_excluded_path(&project_dir_url) {
                                continue;
                            }
                            if !self
                                .platform
                                .identity(&project_dir_url)
                                .is_ok_and(|id| id.kind == FileKind::Directory)
                            {
                                continue;
                            }
                            let Ok(mut session_entries) =
                                self.platform.contents_of_directory(&project_dir_url)
                            else {
                                continue;
                            };
                            session_entries.sort_by(|lhs, rhs| {
                                let lp = SessionMetadataReader::is_jsonl_or_compressed_jsonl(
                                    &file_name_str(lhs).to_lowercase(),
                                );
                                let rp = SessionMetadataReader::is_jsonl_or_compressed_jsonl(
                                    &file_name_str(rhs).to_lowercase(),
                                );
                                rp.cmp(&lp)
                                    .then_with(|| file_name_str(lhs).cmp(&file_name_str(rhs)))
                            });

                            let project_folder_name = file_name_str(&project_dir_url);
                            for session_url in session_entries {
                                if is_cancelled() {
                                    break;
                                }
                                let entry_name = file_name_str(&session_url);
                                if entry_name == ".DS_Store"
                                    || excluded_matcher.is_excluded_path(&session_url)
                                {
                                    continue;
                                }
                                if !self.safety_guard.validate_target(&session_url).is_allowed() {
                                    skipped_protected_count += 1;
                                    continue;
                                }
                                let Some(inspection) = self.sizer.inspect(
                                    &session_url,
                                    InspectOptions {
                                        safety_guard: Some(&self.safety_guard),
                                        capture_snapshot: true,
                                        is_cancelled,
                                        ..InspectOptions::default()
                                    },
                                ) else {
                                    continue;
                                };
                                if is_cancelled() {
                                    break;
                                }
                                if inspection.protected_descendant_reason.is_some() {
                                    skipped_protected_count += 1;
                                    continue;
                                }
                                if inspection.is_directory
                                    && inspection.file_count == 0
                                    && inspection.size_bytes == 0
                                {
                                    continue;
                                }
                                let canonical_path = path_dedup_key(&session_url);
                                if !seen_cleanable_paths.insert(canonical_path) {
                                    continue;
                                }

                                let metadata = self.session_reader.project_session_metadata(
                                    &session_url,
                                    &project_folder_name,
                                    inspection.is_directory,
                                    &session_index,
                                );
                                session_index.register_scanned_session(&metadata);

                                let (rec, note, req_individual, note_msg) = self
                                    .resolve_recommendation(
                                        rule,
                                        &session_url,
                                        inspection.modified_at,
                                        reference_now,
                                    );
                                let mut item = CleanableItem::new(
                                    &profile.id,
                                    &profile.name,
                                    &rule.id,
                                    &metadata.display_name,
                                    entry_name,
                                    session_url.clone(),
                                    rule.category,
                                    Some(rec),
                                    metadata.safety_note_override.unwrap_or(note),
                                    inspection.size_bytes,
                                    inspection.file_count,
                                    inspection.modified_at,
                                    inspection.is_directory,
                                );
                                item.requires_individual_selection = req_individual;
                                item.session_title = metadata.title;
                                item.session_project_name = metadata.project_name;
                                item.exact_session_id = metadata.exact_session_id;
                                item.project_evidence = metadata.project_evidence;
                                item.is_session_artifact = metadata.is_session_artifact;
                                item.cleanup_snapshot = inspection.cleanup_snapshot;
                                item.safety_note_message =
                                    metadata.safety_note_override_message.or(note_msg);
                                discovered_items.push(item);
                                if !user_exclusions.is_excluded_path(&session_url) {
                                    if let Some(p) = progress {
                                        p.add_scan_stats(
                                            inspection.file_count,
                                            inspection.size_bytes,
                                        );
                                    }
                                }
                            }
                        }
                    }

                    ScanTargetMode::RecursiveFiles => {
                        if !self
                            .safety_guard
                            .validate_built_in_container(&target_url)
                            .is_allowed()
                            || !is_directory
                        {
                            skipped_protected_count += 1;
                            continue;
                        }
                        let lowered_suffixes: Vec<String> = rule
                            .allowed_file_suffixes
                            .iter()
                            .map(|s| s.to_lowercase())
                            .collect();
                        let mut pending: Vec<PathBuf> = self
                            .platform
                            .contents_of_directory(&target_url)
                            .unwrap_or_default()
                            .into_iter()
                            .rev()
                            .collect();

                        while let Some(file_url) = pending.pop() {
                            if is_cancelled() {
                                break;
                            }
                            let file_name = file_name_str(&file_url);
                            if file_name.starts_with('.') || excluded_matcher.is_excluded_path(&file_url)
                            {
                                continue;
                            }
                            let Ok(identity) = self.platform.identity(&file_url) else {
                                continue;
                            };
                            if identity.is_hidden_or_system {
                                continue;
                            }
                            if identity.kind == FileKind::Directory {
                                if let Ok(children) = self.platform.contents_of_directory(&file_url)
                                {
                                    pending.extend(children.into_iter().rev());
                                }
                                continue;
                            }
                            if identity.kind != FileKind::Regular {
                                continue;
                            }

                            if !lowered_suffixes.is_empty() {
                                let lower_name = file_name.to_lowercase();
                                if !lowered_suffixes.iter().any(|s| lower_name.ends_with(s)) {
                                    continue;
                                }
                            }

                            if !self.safety_guard.validate_target(&file_url).is_allowed() {
                                skipped_protected_count += 1;
                                continue;
                            }
                            let Some(inspection) = self.sizer.inspect(
                                &file_url,
                                InspectOptions {
                                    safety_guard: None,
                                    capture_snapshot: true,
                                    is_cancelled,
                                    ..InspectOptions::default()
                                },
                            ) else {
                                continue;
                            };
                            if is_cancelled() {
                                break;
                            }
                            let canonical_path = path_dedup_key(&file_url);
                            if !seen_cleanable_paths.insert(canonical_path) {
                                continue;
                            }

                            let metadata = self.session_reader.flat_session_metadata(
                                &file_url,
                                false,
                                rule.session_metadata.as_ref(),
                                &session_index,
                                rule.prompt_extraction.as_ref(),
                            );
                            if rule.category == ScanCategory::Sessions {
                                session_index.register_scanned_session(&metadata);
                            }

                            let (rec, note, req_individual, note_msg) = self
                                .resolve_recommendation(
                                    rule,
                                    &file_url,
                                    inspection.modified_at,
                                    reference_now,
                                );
                            let mut item = CleanableItem::new(
                                &profile.id,
                                &profile.name,
                                &rule.id,
                                &metadata.display_name,
                                file_name,
                                file_url.clone(),
                                rule.category,
                                Some(rec),
                                metadata.safety_note_override.unwrap_or(note),
                                inspection.size_bytes,
                                1,
                                inspection.modified_at,
                                false,
                            );
                            item.requires_individual_selection = req_individual;
                            item.session_title = metadata.title;
                            item.session_project_name = metadata.project_name;
                            item.exact_session_id = metadata.exact_session_id;
                            item.project_evidence = metadata.project_evidence;
                            item.is_session_artifact = metadata.is_session_artifact;
                            item.cleanup_snapshot = inspection.cleanup_snapshot;
                            item.safety_note_message =
                                metadata.safety_note_override_message.or(note_msg);
                            discovered_items.push(item);
                            if !user_exclusions.is_excluded_path(&file_url) {
                                if let Some(p) = progress {
                                    p.add_scan_stats(1, inspection.size_bytes);
                                }
                            }
                        }
                    }

                    ScanTargetMode::TaskWorkspaces => {
                        if !self
                            .safety_guard
                            .validate_built_in_container(&target_url)
                            .is_allowed()
                            || !is_directory
                        {
                            skipped_protected_count += 1;
                            continue;
                        }

                        let workspace_candidates = self.discover_task_workspace_candidates(
                            &target_url,
                            rule,
                            excluded_matcher,
                            is_cancelled,
                        );

                        for candidate in workspace_candidates {
                            if is_cancelled() {
                                break;
                            }
                            let task_url = candidate.path;
                            if self.has_active_declared_lock(&task_url, &rule.lock_files) {
                                continue;
                            }
                            if !self
                                .safety_guard
                                .validate_target_with_profile(&task_url, rule.safety_profile)
                                .is_allowed()
                            {
                                skipped_protected_count += 1;
                                continue;
                            }

                            let mut worktree_info: Option<GitWorktreeInfo> = None;
                            let mut resolved_worktree_subpath: Option<String> = None;
                            if let Some(ref subpath) = rule.worktree_subpath {
                                let targets = self.resolve_worktree_targets(&task_url, subpath);
                                let mut verified_targets: Vec<(String, GitWorktreeInfo)> =
                                    Vec::new();
                                let mut blocked_worktree = false;
                                for (rel_subpath, target_path) in targets {
                                    if let Some(info) =
                                        self.worktree_hook.inspect_worktree(&target_path, true)
                                    {
                                        if collect_workspace_hints {
                                            common_git_dir_hints
                                                .insert(info.common_git_dir_path.clone());
                                        }
                                        if info.is_locked {
                                            skipped_protected_count += 1;
                                            blocked_worktree = true;
                                            break;
                                        }
                                        verified_targets.push((rel_subpath, info));
                                    } else if self
                                        .worktree_hook
                                        .may_contain_git_metadata(&target_path)
                                    {
                                        skipped_protected_count += 1;
                                        blocked_worktree = true;
                                        break;
                                    }
                                }
                                if blocked_worktree {
                                    continue;
                                }
                                if verified_targets.len() == 1 {
                                    let (rel, info) = verified_targets.remove(0);
                                    worktree_info = Some(info);
                                    resolved_worktree_subpath = Some(rel);
                                } else if !verified_targets.is_empty() {
                                    let any_dirty = if verified_targets
                                        .iter()
                                        .any(|(_, i)| i.has_uncommitted_changes == Some(true))
                                    {
                                        Some(true)
                                    } else if verified_targets
                                        .iter()
                                        .all(|(_, i)| i.has_uncommitted_changes == Some(false))
                                    {
                                        Some(false)
                                    } else {
                                        None
                                    };
                                    let any_unmerged = if verified_targets
                                        .iter()
                                        .any(|(_, i)| i.has_unmerged_commits == Some(true))
                                    {
                                        Some(true)
                                    } else if verified_targets
                                        .iter()
                                        .all(|(_, i)| i.has_unmerged_commits == Some(false))
                                    {
                                        Some(false)
                                    } else {
                                        None
                                    };
                                    let primary = &verified_targets[0].1;
                                    worktree_info = Some(GitWorktreeInfo {
                                        worktree_path: primary.worktree_path.clone(),
                                        git_dir_path: primary.git_dir_path.clone(),
                                        common_git_dir_path: primary.common_git_dir_path.clone(),
                                        is_locked: false,
                                        has_uncommitted_changes: any_dirty,
                                        has_unmerged_commits: any_unmerged,
                                        registration_identity: primary.registration_identity.clone(),
                                    });
                                    resolved_worktree_subpath = Some(subpath.clone());
                                }
                            }

                            let Some(inspection) = self.sizer.inspect(
                                &task_url,
                                InspectOptions {
                                    safety_guard: Some(&self.safety_guard),
                                    safety_profile: rule.safety_profile,
                                    capture_snapshot: true,
                                    is_cancelled,
                                    ..InspectOptions::default()
                                },
                            ) else {
                                continue;
                            };
                            if is_cancelled() {
                                break;
                            }
                            if inspection.protected_descendant_reason.is_some() {
                                skipped_protected_count += 1;
                                continue;
                            }
                            if inspection.is_directory
                                && inspection.file_count == 0
                                && inspection.size_bytes == 0
                            {
                                continue;
                            }

                            let canonical_path = path_dedup_key(&task_url);
                            let existing_completion_marker =
                                rule.workspace_completion.as_ref().and_then(|wc| {
                                    let marker = task_url.join(&wc.marker_file);
                                    self.platform.identity(&marker).ok().map(|_| marker)
                                });
                            let completed_task_title = existing_completion_marker
                                .as_deref()
                                .and_then(|marker| {
                                    let keys = rule
                                        .workspace_completion
                                        .as_ref()
                                        .map(|wc| wc.title_keys.as_slice())
                                        .unwrap_or(&[]);
                                    self.session_reader
                                        .task_workspace_completion_title(marker, keys)
                                });

                            let metadata = self.session_reader.task_workspace_metadata(
                                &task_url,
                                candidate.parent_folder_name.as_deref(),
                                worktree_info.as_ref(),
                                completed_task_title.as_deref(),
                                &session_index,
                            );

                            if let Some(activity_guard) =
                                self.session_activity_guards.get(&profile.id)
                            {
                                let verdict = activity_guard.evaluate_activity(
                                    &task_url,
                                    Some(inspection.modified_at),
                                    reference_now,
                                );
                                if verdict.is_active() {
                                    if !seen_protected_paths.insert(canonical_path) {
                                        continue;
                                    }
                                    protected_items.push(Self::make_guarded_active_session_item(
                                        profile,
                                        rule,
                                        &task_url,
                                        &metadata,
                                        &inspection,
                                        resolved_worktree_subpath.as_deref(),
                                        &verdict,
                                    ));
                                    continue;
                                }
                            }

                            if !seen_cleanable_paths.insert(canonical_path) {
                                continue;
                            }

                            let (note, note_msg, req_individual) =
                                Self::resolve_task_workspace_guidance(
                                    rule,
                                    worktree_info.as_ref(),
                                    existing_completion_marker.is_some(),
                                );

                            let mut item = CleanableItem::new(
                                &profile.id,
                                &profile.name,
                                &rule.id,
                                &metadata.display_name,
                                file_name_str(&task_url),
                                task_url.clone(),
                                rule.category,
                                Some(CleanupRecommendation::ReviewSuggested),
                                note,
                                inspection.size_bytes,
                                inspection.file_count,
                                inspection.modified_at,
                                inspection.is_directory,
                            );
                            item.requires_individual_selection = req_individual;
                            item.session_title = metadata.title;
                            item.session_project_name = metadata.project_name;
                            item.project_evidence = metadata.project_evidence;
                            item.cleanup_snapshot = inspection.cleanup_snapshot;
                            item.safety_note_message = note_msg;
                            item.safety_profile = rule.safety_profile;
                            item.active_lock_file_names = rule.lock_files.clone();
                            item.worktree_subpath = resolved_worktree_subpath;
                            discovered_items.push(item);

                            if !user_exclusions.is_excluded_path(&task_url) {
                                if let Some(p) = progress {
                                    p.add_scan_stats(inspection.file_count, inspection.size_bytes);
                                }
                            }
                        }
                    }
                }
            }
        }

        discovered_items.sort_by(|lhs, rhs| {
            rhs.size_bytes
                .cmp(&lhs.size_bytes)
                .then_with(|| rhs.modified_at.cmp(&lhs.modified_at))
        });
        protected_items.sort_by(|lhs, rhs| {
            rhs.size_bytes
                .cmp(&lhs.size_bytes)
                .then_with(|| CoreTextCompare::case_insensitive_cmp(&lhs.display_name, &rhs.display_name))
        });

        if has_detected_client {
            if let Some(p) = progress {
                let total_bytes: i64 = discovered_items.iter().map(|i| i.size_bytes).sum();
                p.measure_client(
                    &profile.id,
                    &profile.name,
                    &profile.symbol_name,
                    &profile.accent_token,
                    profile.kind,
                    total_bytes,
                    discovered_items.len(),
                    false,
                );
            }
        }

        let summary = ClientScanSummary::new(
            profile.clone(),
            discovered_items,
            protected_items,
            skipped_protected_count,
        );
        let mut workspace_hints = HashSet::new();
        if collect_workspace_hints {
            workspace_hints = session_index.workspace_paths();
            for item in &summary.items {
                if let Some(path) = item
                    .project_evidence
                    .as_ref()
                    .and_then(crate::models::SessionProjectEvidence::path)
                {
                    workspace_hints.insert(path.to_string());
                }
            }
        }

        ProfileScanOutcome {
            summary,
            workspace_hints,
            common_git_dir_hints,
        }
    }

    fn prioritized_rules_for_session_association(rules: &[ScanRule]) -> Vec<&ScanRule> {
        fn priority(rule: &ScanRule) -> u8 {
            if rule.recommendation == CleanupRecommendation::NotRecommended {
                return 5;
            }
            if rule.category == ScanCategory::Sessions {
                return match rule.mode {
                    ScanTargetMode::ProjectSessions | ScanTargetMode::RecursiveFiles => 0,
                    ScanTargetMode::Children => 1,
                    ScanTargetMode::TaskWorkspaces => 2,
                    ScanTargetMode::Directory => 3,
                };
            }
            4
        }

        let mut indexed: Vec<(usize, &ScanRule)> = rules.iter().enumerate().collect();
        indexed.sort_by(|(idx_a, a), (idx_b, b)| {
            match priority(a).cmp(&priority(b)) {
                Ordering::Equal => idx_a.cmp(idx_b),
                ord => ord,
            }
        });
        indexed.into_iter().map(|(_, r)| r).collect()
    }

    fn resolve_recommendation(
        &self,
        rule: &ScanRule,
        path: &Path,
        modified_at: FileTimestamp,
        reference_now: FileTimestamp,
    ) -> (CleanupRecommendation, String, bool, Option<LocalizedMessage>) {
        if rule.category != ScanCategory::Sessions {
            return (rule.recommendation, rule.explanation.clone(), false, None);
        }

        let ext = PlatformPath::path_extension(&file_name_str(path)).to_lowercase();
        if rule.is_session_archive == Some(true) || ext == "zst" || ext == "zstd" {
            return (
                CleanupRecommendation::ReviewSuggested,
                "已归档的历史会话，确认无需保留后可勾选清理。".to_string(),
                false,
                Some(LocalizedMessage::new("core.session.archived")),
            );
        }

        let stale_cutoff = reference_now.adding_secs(-self.stale_session_days * 86_400);
        if modified_at < stale_cutoff {
            return (
                CleanupRecommendation::ReviewSuggested,
                format!(
                    "超过 {} 天未活跃的历史会话，确认无需保留后可勾选清理。",
                    self.stale_session_days
                ),
                false,
                Some(LocalizedMessage::with_param(
                    "core.session.stale",
                    "days",
                    LocalizedParam::Int(self.stale_session_days),
                )),
            );
        }

        (rule.recommendation, rule.explanation.clone(), false, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn make_guarded_active_session_item(
        profile: &AIClientProfile,
        rule: &ScanRule,
        task_url: &Path,
        metadata: &SessionItemMetadata,
        inspection: &PathInspectionResult,
        resolved_worktree_subpath: Option<&str>,
        verdict: &SessionActivityVerdict,
    ) -> CleanableItem {
        let note = "活跃会话守卫：该目录被归属的 AI 客户端模块判定为进行中的会话目录，已默认排除出清理项；确认会话已结束后，可经双重风险确认显式纳入本次清理。";
        let note_msg = LocalizedMessage::new("core.sessionGuard.protectedItemNote");
        let mut item = CleanableItem::new(
            &profile.id,
            &profile.name,
            &rule.id,
            &metadata.display_name,
            file_name_str(task_url),
            task_url.to_path_buf(),
            ScanCategory::ProtectedData,
            Some(CleanupRecommendation::NotRecommended),
            note,
            inspection.size_bytes,
            inspection.file_count,
            inspection.modified_at,
            inspection.is_directory,
        );
        item.requires_individual_selection = true;
        item.session_title = metadata.title.clone();
        item.session_project_name = metadata.project_name.clone();
        item.exact_session_id = metadata.exact_session_id.clone();
        item.project_evidence = metadata.project_evidence.clone();
        item.is_session_artifact = metadata.is_session_artifact;
        item.cleanup_snapshot = inspection.cleanup_snapshot.clone();
        item.safety_note_message = Some(note_msg);
        item.safety_profile = rule.safety_profile;
        item.active_lock_file_names = rule.lock_files.clone();
        item.worktree_subpath = resolved_worktree_subpath.map(ToString::to_string);
        item.session_activity_guard_reasons = Some(verdict.reasons.clone());
        item
    }

    fn discover_task_workspace_candidates(
        &self,
        root_url: &Path,
        rule: &ScanRule,
        excluded_matcher: &ExcludedItemMatcher,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Vec<TaskWorkspaceCandidate> {
        if rule.any_markers.is_empty() {
            return Vec::new();
        }
        let case_insensitive = self.platform.paths_are_case_insensitive();
        let excluded_names: HashSet<String> = rule
            .exclude_dir_names
            .iter()
            .map(|s| if case_insensitive { s.to_lowercase() } else { s.clone() })
            .collect();

        let should_skip = |url: &Path| -> bool {
            let name = file_name_str(url);
            if name == ".DS_Store" {
                return true;
            }
            if rule.skip_hidden_dirs && name.starts_with('.') {
                return true;
            }
            let key = if case_insensitive {
                name.to_lowercase()
            } else {
                name
            };
            if excluded_names.contains(&key) {
                return true;
            }
            excluded_matcher.is_excluded_path(url)
        };

        let Ok(level1_entries) = self.platform.contents_of_directory(root_url) else {
            return Vec::new();
        };

        let mut candidates = Vec::new();
        for entry_url in level1_entries {
            if is_cancelled() {
                break;
            }
            if should_skip(&entry_url) {
                continue;
            }
            if !self
                .platform
                .identity(&entry_url)
                .is_ok_and(|id| id.kind == FileKind::Directory)
            {
                continue;
            }
            if self.matches_any_marker(&entry_url, &rule.any_markers) {
                candidates.push(TaskWorkspaceCandidate {
                    path: entry_url,
                    parent_folder_name: None,
                });
                continue;
            }

            if rule.workspace_max_depth < 2 {
                continue;
            }
            let Ok(level2_entries) = self.platform.contents_of_directory(&entry_url) else {
                continue;
            };
            let parent_name = file_name_str(&entry_url);
            for nested_url in level2_entries {
                if is_cancelled() {
                    break;
                }
                if should_skip(&nested_url) {
                    continue;
                }
                if !self
                    .platform
                    .identity(&nested_url)
                    .is_ok_and(|id| id.kind == FileKind::Directory)
                {
                    continue;
                }
                if self.matches_any_marker(&nested_url, &rule.any_markers) {
                    candidates.push(TaskWorkspaceCandidate {
                        path: nested_url,
                        parent_folder_name: Some(parent_name.clone()),
                    });
                }
            }
        }
        candidates
    }

    fn matches_any_marker(&self, directory_url: &Path, markers: &[String]) -> bool {
        for marker in markers {
            let marker_url = directory_url.join(marker);
            let Ok(identity) = self.platform.identity(&marker_url) else {
                continue;
            };
            if marker == ".git" {
                if identity.kind == FileKind::Regular {
                    return true;
                }
                continue;
            }
            if matches!(identity.kind, FileKind::Regular | FileKind::Directory) {
                return true;
            }
        }
        false
    }

    fn has_active_declared_lock(&self, directory_url: &Path, lock_files: &[String]) -> bool {
        for lock_file in lock_files {
            let lock_url = directory_url.join(lock_file);
            if !self
                .platform
                .identity(&lock_url)
                .is_ok_and(|id| id.kind == FileKind::Regular)
            {
                continue;
            }
            if self.platform.has_active_file_lock(&lock_url) {
                return true;
            }
        }
        false
    }

    fn resolve_worktree_targets(&self, task_url: &Path, subpath: &str) -> Vec<(String, PathBuf)> {
        if subpath != "*" && !subpath.ends_with("/*") {
            return vec![(subpath.to_string(), Self::resolve_worktree_url(task_url, subpath))];
        }
        let base_subpath = if subpath == "*" {
            ""
        } else {
            &subpath[..subpath.len() - 2]
        };
        let base_url = if base_subpath.is_empty() {
            task_url.to_path_buf()
        } else {
            task_url.join(base_subpath)
        };
        let mut targets = Vec::new();
        if self.worktree_hook.may_contain_git_metadata(&base_url) {
            let rel = if base_subpath.is_empty() {
                ".".to_string()
            } else {
                base_subpath.to_string()
            };
            targets.push((rel, base_url.clone()));
        }
        if !self
            .platform
            .identity(&base_url)
            .is_ok_and(|id| id.kind == FileKind::Directory)
        {
            return targets;
        }
        let Ok(mut children) = self.platform.contents_of_directory(&base_url) else {
            return targets;
        };
        children.sort_by(|a, b| file_name_str(a).cmp(&file_name_str(b)));
        for child in children {
            let name = file_name_str(&child);
            if name.starts_with('.') {
                continue;
            }
            if !self
                .platform
                .identity(&child)
                .is_ok_and(|id| id.kind == FileKind::Directory)
            {
                continue;
            }
            if self.worktree_hook.may_contain_git_metadata(&child) {
                let rel = if base_subpath.is_empty() {
                    name
                } else {
                    format!("{base_subpath}/{name}")
                };
                targets.push((rel, child));
            }
        }
        targets
    }

    fn resolve_worktree_url(task_url: &Path, subpath: &str) -> PathBuf {
        if subpath == "." || subpath.is_empty() {
            task_url.to_path_buf()
        } else {
            task_url.join(subpath)
        }
    }

    fn resolve_task_workspace_guidance(
        rule: &ScanRule,
        worktree_info: Option<&GitWorktreeInfo>,
        has_completion_marker: bool,
    ) -> (String, Option<LocalizedMessage>, bool) {
        if worktree_info.and_then(|w| w.has_unmerged_commits) == Some(true) {
            if worktree_info.and_then(|w| w.has_uncommitted_changes) == Some(true) {
                return (
                    "当前工作树包含未提交改动，也包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。".to_string(),
                    Some(LocalizedMessage::new("core.workspace.dirtyAndUnmerged")),
                    true,
                );
            }
            return (
                "当前工作树包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。".to_string(),
                Some(LocalizedMessage::new("core.workspace.unmergedCommits")),
                true,
            );
        }
        if worktree_info.and_then(|w| w.has_uncommitted_changes) == Some(true) {
            return (
                "工作树包含未提交改动，请确认无需保留后再逐条勾选；移入废纸篓后将自动注销 Git worktree 登记。".to_string(),
                Some(LocalizedMessage::new("core.workspace.uncommittedChanges")),
                true,
            );
        }
        if worktree_info.and_then(|w| w.has_uncommitted_changes) == Some(false)
            && worktree_info.and_then(|w| w.has_unmerged_commits) == Some(false)
            && has_completion_marker
        {
            return (
                "已完成的历史任务沙箱，移入废纸篓后将自动清理对应的 Git worktree 登记，确认无需保留后可勾选清理。".to_string(),
                Some(LocalizedMessage::new("core.workspace.completedWorktree")),
                false,
            );
        }
        if worktree_info.is_some() {
            return (
                "隔离 Git worktree 工作目录，移入废纸篓后将自动注销主仓库 worktree 登记，请确认分支已合并后再逐条勾选。".to_string(),
                Some(LocalizedMessage::new("core.workspace.gitWorktree")),
                true,
            );
        }
        if has_completion_marker {
            return (
                "已完成的历史任务沙箱目录，确认无需保留后可勾选移入废纸篓。".to_string(),
                Some(LocalizedMessage::new("core.workspace.completed")),
                false,
            );
        }
        (rule.explanation.clone(), None, true)
    }
}
