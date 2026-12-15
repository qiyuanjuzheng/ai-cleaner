use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::Value;

use aicleaner_core::dev_cache::DevCacheScannedSnapshot;
use aicleaner_core::inventory::{
    InventoryCleaner, InventorySnapshot, PreparedInventoryCleanup, ResolvedInventorySource,
};
use aicleaner_core::models::CleanableItem;
use aicleaner_core::platform::PlatformAdapter;
use aicleaner_core::plugins::ClientPackLoader;
use aicleaner_core::process::{ProcessLaunching, SystemProcessLauncher};
use aicleaner_core::rules::{AIClientProfile, BuiltInClientRules};
use aicleaner_core::safety::{FileCleanupSnapshot, PlatformTrashPerformer, SafetyGuard, TrashCleaner};
use aicleaner_core::scan::{
    CleanupSelectionSummary, ProjectLocationMatcher, ProjectSessionCatalog, ProjectSpaceIndex,
    ScanEngine, ScanItemBuckets, ScanItemFilter, ScanItemGroupBy, ScanItemProjectBuckets,
    ScanItemSort, ScanPerforming, ScanReport, SessionActivityGuard, SessionProject,
    SessionProjectID,
};
use aicleaner_core::storage::{
    CleanupHistoryStore, ClientPackStore, ExcludedItemRecord, ExcludedItemStore,
    InstalledPluginSnapshot, ProjectProtectionStore, RepoRootStore, SettingsStore,
};
use aicleaner_core::uninstall::{
    ClientInstallSpec, InstallRuleCatalog, PackageManagerRunner, SystemRunningProcessLister,
    UninstallExecutor, UninstallPlan, UninstallPlanner,
};

use crate::multica_guard::MulticaSessionActivityGuard;

#[derive(Clone)]
pub struct ScanSession {
    pub id: String,
    pub raw_report: ScanReport,
    pub catalog: ProjectSessionCatalog,
    pub legacy_protection: ProjectLocationMatcher,
    pub report: ScanReport,
    pub items_by_id: HashMap<String, CleanableItem>,
    pub search_index: HashMap<String, String>,
    pub snapshots: HashMap<String, FileCleanupSnapshot>,
    pub protected_paths: BTreeSet<String>,
    pub protected_project_spaces: BTreeMap<String, BTreeSet<String>>,
    pub excluded_items: Vec<ExcludedItemRecord>,
}

impl ScanSession {
    pub fn new(
        id: String,
        report: ScanReport,
        snapshots: HashMap<String, FileCleanupSnapshot>,
        protected_paths: BTreeSet<String>,
        protected_project_spaces: BTreeMap<String, BTreeSet<String>>,
        excluded_items: Vec<ExcludedItemRecord>,
        platform: &dyn PlatformAdapter,
    ) -> Self {
        let protected_paths_hs: HashSet<String> = protected_paths.iter().cloned().collect();
        let protected_spaces_hm: HashMap<String, HashSet<String>> = protected_project_spaces
            .iter()
            .map(|(k, v)| (k.clone(), v.iter().cloned().collect()))
            .collect();
        let catalog = ProjectSessionCatalog::from_items(&report.project_items);
        let empty_index = ProjectSpaceIndex::empty();
        let empty_spaces = HashMap::new();
        let legacy_protection = catalog.protection(
            &protected_paths_hs,
            &empty_index,
            &empty_spaces,
            Some(platform),
        );
        let union_protection = catalog.protection(
            &protected_paths_hs,
            &report.project_space_index,
            &protected_spaces_hm,
            Some(platform),
        );
        let display_report = report
            .filtering_excluded_records(&excluded_items, Some(&catalog), Some(platform))
            .applying_project_protection(&union_protection, Some(platform));
        let mut items_by_id = HashMap::new();
        for item in display_report.all_displayed_items() {
            items_by_id.entry(item.id.clone()).or_insert(item);
        }
        let search_index = items_by_id
            .iter()
            .map(|(k, v)| (k.clone(), ScanItemFilter::searchable_text(v)))
            .collect();
        Self {
            id,
            raw_report: report,
            catalog,
            legacy_protection,
            report: display_report,
            items_by_id,
            search_index,
            snapshots,
            protected_paths,
            protected_project_spaces,
            excluded_items,
        }
    }
}

#[derive(Clone)]
pub struct ProjectScope {
    pub project: SessionProject,
    pub client_id: Option<String>,
}

#[derive(Clone)]
pub struct ScopedItems {
    pub all: Vec<CleanableItem>,
    pub filtered: Vec<CleanableItem>,
    pub is_project_scope: bool,
    pub is_project_space_scope: bool,
}

#[derive(Clone, PartialEq)]
pub struct QueryCacheKey {
    pub scan_id: String,
    pub report_revision: usize,
    pub project_id: Option<SessionProjectID>,
    pub project_client_id: Option<String>,
    pub scope: Option<Value>,
    pub filter: Option<Value>,
    pub sort: ScanItemSort,
    pub group_by: ScanItemGroupBy,
}

#[derive(Clone)]
pub struct CachedQuery {
    pub key: QueryCacheKey,
    pub scoped: ScopedItems,
    pub buckets: ScanItemBuckets,
    pub project_buckets: Option<ScanItemProjectBuckets>,
    pub ordered_items: Vec<CleanableItem>,
}

#[derive(Clone)]
pub struct CleanupPreview {
    pub token: String,
    pub scan_id: String,
    pub report_revision: usize,
    pub selection_revision: usize,
    pub summary: CleanupSelectionSummary,
}

#[derive(Clone)]
pub struct UninstallPreview {
    pub token: String,
    pub plan: UninstallPlan,
}

#[derive(Clone)]
pub struct DevCachePreview {
    pub snapshot_id: String,
    pub requested_item_ids: HashSet<String>,
}

#[derive(Clone)]
pub struct InventoryPreview {
    pub token: String,
    pub prepared: PreparedInventoryCleanup,
    pub sources: Vec<ResolvedInventorySource>,
    pub cleaner: InventoryCleaner,
}

#[derive(Clone)]
pub struct BuiltInClientState {
    pub profile: AIClientProfile,
    pub enabled: bool,
    pub has_uninstall: bool,
}

pub fn built_in_session_activity_guards(
    platform: &Arc<dyn PlatformAdapter>,
) -> HashMap<String, Arc<dyn SessionActivityGuard>> {
    let mut guards: HashMap<String, Arc<dyn SessionActivityGuard>> = HashMap::new();
    guards.insert(
        MulticaSessionActivityGuard::CLIENT_ID.to_string(),
        Arc::new(MulticaSessionActivityGuard::new(Arc::clone(platform))),
    );
    guards
}

pub struct ServerState {
    pub platform: Arc<dyn PlatformAdapter>,
    pub safety_guard: SafetyGuard,
    pub command_launcher: Arc<dyn ProcessLaunching>,
    pub scanner: Arc<dyn ScanPerforming>,
    pub cleaner: Arc<TrashCleaner>,
    pub uninstall_planner: UninstallPlanner,
    pub uninstall_executor: UninstallExecutor,
    pub repo_roots: RepoRootStore,
    pub exclusions: ExcludedItemStore,
    pub history: CleanupHistoryStore,
    pub project_protection: ProjectProtectionStore,
    pub settings: SettingsStore,
    pub plugin_store: ClientPackStore,
    pub plugin_loader: ClientPackLoader,
    pub using_default_scanner: bool,
    pub using_default_uninstall_planner: bool,
    pub plugin_snapshots: Vec<InstalledPluginSnapshot>,
    pub built_in_client_states: Vec<BuiltInClientState>,
    pub merged_install_specs: HashMap<String, ClientInstallSpec>,

    pub handshaken: bool,
    pub should_shutdown: bool,
    pub last_request_at: Instant,
    pub in_flight_count: usize,
    pub last_progress_at: Option<Instant>,
    pub active_scan_id: Option<String>,
    pub active_scan_cancel_flag: Option<Arc<AtomicBool>>,
    pub scan_thread: Option<JoinHandle<()>>,
    pub session: Option<ScanSession>,
    pub cached_queries: Vec<CachedQuery>,
    pub report_revision: usize,
    pub selection_revision: usize,
    pub selected_ids: HashSet<String>,
    pub preview: Option<CleanupPreview>,
    pub uninstall_preview: Option<UninstallPreview>,
    pub latest_dev_cache_snapshot: Option<DevCacheScannedSnapshot>,
    pub latest_dev_cache_preview: Option<DevCachePreview>,
    pub inventory_revision: usize,
    pub inventory_snapshot: Option<InventorySnapshot>,
    pub inventory_paths_by_id: HashMap<String, String>,
    pub inventory_sources: Vec<ResolvedInventorySource>,
    pub inventory_cleaner: Option<InventoryCleaner>,
    pub inventory_preview: Option<InventoryPreview>,
}

impl ServerState {
    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        custom_scanner: Option<Arc<dyn ScanPerforming>>,
        custom_cleaner: Option<Arc<TrashCleaner>>,
    ) -> Self {
        let data_dir = platform.user_data_directory();
        let safety_guard = custom_scanner
            .as_ref()
            .map(|s| s.safety_guard().clone())
            .unwrap_or_else(|| SafetyGuard::new(Arc::clone(&platform), None, HashSet::new()));
        let command_launcher: Arc<dyn ProcessLaunching> = Arc::new(SystemProcessLauncher::new());
        let cleaner = custom_cleaner.unwrap_or_else(|| {
            Arc::new(TrashCleaner::new(
                safety_guard.clone(),
                Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
            ))
        });
        let repo_roots = RepoRootStore::new(data_dir.join("repo-roots.json"), safety_guard.clone());
        let exclusions = ExcludedItemStore::new(
            data_dir.join("excluded-items.json"),
            Some(platform.paths_are_case_insensitive()),
        );
        let history = CleanupHistoryStore::new(data_dir.join("cleanup-history.json"));
        let project_protection =
            ProjectProtectionStore::new(data_dir.join("protected-projects.json"));
        let settings = SettingsStore::new(&data_dir).with_legacy_macos_appearance();
        let plugin_store = ClientPackStore::new(Arc::clone(&platform), None);
        let plugin_loader = ClientPackLoader::new(
            Arc::clone(&platform),
            Some(safety_guard.clone()),
            Some(plugin_store.clone()),
            None,
        );

        let disabled_built_in_ids: HashSet<String> = settings
            .load()
            .map(|s| s.disabled_built_in_client_ids.into_iter().collect())
            .unwrap_or_default();
        let built_in_profiles =
            BuiltInClientRules::profiles_for(platform.as_ref(), Some(&safety_guard));
        let built_in_install_specs = InstallRuleCatalog::specs(platform.as_ref());
        let catalog = plugin_loader.load_and_merge(&built_in_profiles, &built_in_install_specs);
        let active_scan_profiles: Vec<AIClientProfile> = catalog
            .merged_profiles
            .iter()
            .filter(|p| !disabled_built_in_ids.contains(&p.id))
            .cloned()
            .collect();

        let built_in_client_states: Vec<BuiltInClientState> = built_in_profiles
            .into_iter()
            .map(|profile| {
                let enabled = !disabled_built_in_ids.contains(&profile.id);
                let has_uninstall = built_in_install_specs.contains_key(&profile.id);
                BuiltInClientState {
                    profile,
                    enabled,
                    has_uninstall,
                }
            })
            .collect();

        let using_default_scanner = custom_scanner.is_none();
        let scanner: Arc<dyn ScanPerforming> = custom_scanner.unwrap_or_else(|| {
            let mut engine = ScanEngine::new(
                Arc::clone(&platform),
                Some(platform.home_directory()),
                Some(active_scan_profiles),
                Some(safety_guard.clone()),
            );
            engine.session_activity_guards = built_in_session_activity_guards(&platform);
            Arc::new(engine)
        });

        let pm_runner =
            PackageManagerRunner::new(Arc::clone(&platform), Some(Arc::clone(&command_launcher)), None);
        let process_lister: Arc<dyn aicleaner_core::uninstall::RunningProcessListing> =
            Arc::new(SystemRunningProcessLister::new(
                platform.platform(),
                Some(Arc::clone(&command_launcher)),
            ));
        let uninstall_planner = UninstallPlanner::new(
            Arc::clone(&platform),
            Some(safety_guard.clone()),
            Some(catalog.merged_profiles.clone()),
            Some(catalog.merged_install_specs.clone()),
            Some(pm_runner.clone()),
            Some(Arc::clone(&process_lister)),
            Some(project_protection.clone()),
        );
        let uninstall_executor = UninstallExecutor::new(
            Arc::clone(&platform),
            Some(safety_guard.clone()),
            Some(pm_runner),
            Some(process_lister),
            Some(cleaner.performer_arc()),
            Some(project_protection.clone()),
        );

        Self {
            platform,
            safety_guard,
            command_launcher,
            scanner,
            cleaner,
            uninstall_planner,
            uninstall_executor,
            repo_roots,
            exclusions,
            history,
            project_protection,
            settings,
            plugin_store,
            plugin_loader,
            using_default_scanner,
            using_default_uninstall_planner: true,
            plugin_snapshots: catalog.snapshots,
            built_in_client_states,
            merged_install_specs: catalog.merged_install_specs,
            handshaken: false,
            should_shutdown: false,
            last_request_at: Instant::now(),
            in_flight_count: 0,
            last_progress_at: None,
            active_scan_id: None,
            active_scan_cancel_flag: None,
            scan_thread: None,
            session: None,
            cached_queries: Vec::new(),
            report_revision: 0,
            selection_revision: 0,
            selected_ids: HashSet::new(),
            preview: None,
            uninstall_preview: None,
            latest_dev_cache_snapshot: None,
            latest_dev_cache_preview: None,
            inventory_revision: 0,
            inventory_snapshot: None,
            inventory_paths_by_id: HashMap::new(),
            inventory_sources: Vec::new(),
            inventory_cleaner: None,
            inventory_preview: None,
        }
    }

    pub fn replace_selection(&mut self, next: HashSet<String>) {
        if next != self.selected_ids {
            self.selected_ids = next;
            self.selection_revision += 1;
            self.preview = None;
        }
    }

    pub fn selection_result(&self, scan: &ScanSession) -> Value {
        let summary = CleanupSelectionSummary::new(&self.selected_ids, &scan.items_by_id);
        crate::wire::selection(&summary, self.selection_revision)
    }

    pub fn refresh_session(
        &mut self,
        scan: &ScanSession,
        report: ScanReport,
        protected_paths: BTreeSet<String>,
        protected_project_spaces: BTreeMap<String, BTreeSet<String>>,
        excluded_items: Vec<ExcludedItemRecord>,
    ) -> ScanSession {
        let next = ScanSession::new(
            scan.id.clone(),
            report,
            scan.snapshots.clone(),
            protected_paths,
            protected_project_spaces,
            excluded_items,
            self.platform.as_ref(),
        );
        self.session = Some(next.clone());
        self.cached_queries.clear();
        self.report_revision += 1;
        self.preview = None;
        let filtered_selection: HashSet<String> = self
            .selected_ids
            .iter()
            .filter(|id| {
                next.items_by_id
                    .get(*id)
                    .is_some_and(|item| item.hard_protection_reason.is_none())
            })
            .cloned()
            .collect();
        self.replace_selection(filtered_selection);
        next
    }

    pub fn cancel_active_scan(&mut self) {
        self.active_scan_id = None;
        if let Some(flag) = self.active_scan_cancel_flag.take() {
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    pub fn clear_inventory_state(&mut self) {
        self.inventory_snapshot = None;
        self.inventory_paths_by_id.clear();
        self.inventory_sources.clear();
        self.inventory_cleaner = None;
        self.inventory_preview = None;
    }

    pub fn is_idle(&self, now: Instant, idle_timeout: Duration) -> bool {
        self.active_scan_id.is_none()
            && self.in_flight_count == 0
            && self.session.is_none()
            && self.inventory_snapshot.is_none()
            && self.inventory_preview.is_none()
            && self.latest_dev_cache_snapshot.is_none()
            && now.saturating_duration_since(self.last_request_at) >= idle_timeout
    }
}
