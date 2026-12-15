use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aicleaner_core::models::{
    CleanableItem, CleanupRecommendation, RuleSafetyProfile, ScanCategory, ScanTargetMode,
};
use aicleaner_core::platform::{
    FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformKind, PlatformPath, Principal,
    SandboxPlatformAdapter,
};
use aicleaner_core::rules::{
    AIClientProfile, BuiltInClientRules, ProfileKind, ProjectSpaceHint, ProjectSpaceHintKind,
    ScanRule,
};
use aicleaner_core::safety::SafetyGuard;
use aicleaner_core::scan::{
    session_activity_reason_key, CleanupSelectionSummary, ClientScanSummary, DirectorySizer,
    DiskUsageSnapshot, InspectOptions, MarkerRecencyActivityDetector, ScanClientDetectionState,
    ScanItemAge, ScanItemBuckets, ScanItemFilter, ScanItemSelection, ScanItemSort,
    ScanProgressClient, ScanProgressEmitter, ScanReport, ScanStage, SelectionToggle,
    SessionActivityGuard, StartupDiskCapacityReader, TempDirectoryScanner,
};
use aicleaner_core::storage::ExcludedItemMatcher;

struct TestSandbox {
    root: PathBuf,
    home: PathBuf,
}

impl TestSandbox {
    fn new(prefix: &str) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let raw = std::env::temp_dir().join(format!("aicl-rust-scan-{prefix}-{pid}-{id}"));
        let _ = fs::remove_dir_all(&raw);
        fs::create_dir_all(&raw).expect("create sandbox root");
        let root = fs::canonicalize(&raw).unwrap_or(raw);
        let home = root.join("home");
        fs::create_dir_all(&home).expect("create sandbox home");
        Self { root, home }
    }

    fn create_dir(&self, rel: &str) -> PathBuf {
        let p = self.home.join(rel);
        fs::create_dir_all(&p).expect("create dir");
        p
    }

    fn create_file(&self, rel: &str, bytes: usize) -> PathBuf {
        let p = self.home.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&p, vec![b'z'; bytes]).expect("write file");
        p
    }
}

impl Drop for TestSandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn make_profile(id: &str, name: &str, kind: ProfileKind) -> AIClientProfile {
    AIClientProfile {
        id: id.into(),
        name: name.into(),
        symbol_name: "sparkles".into(),
        accent_token: "claude".into(),
        description: "test".into(),
        protected_summary: "protected".into(),
        rules: vec![],
        temp_signatures: vec![],
        kind,
        repo_worktree_paths: vec![],
        project_space_hints: vec![],
        temp_lock_markers: vec![],
        session_index_adapter: None,
    }
}

fn make_item(
    client_id: &str,
    client_name: &str,
    path: PathBuf,
    size_bytes: i64,
    is_directory: bool,
    category: ScanCategory,
    recommendation: CleanupRecommendation,
    modified_at: FileTimestamp,
) -> CleanableItem {
    let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(&path));
    CleanableItem::new(
        client_id,
        client_name,
        format!("{client_id}-rule"),
        name.clone(),
        name,
        path,
        category,
        Some(recommendation),
        "测试条目",
        size_bytes,
        1,
        modified_at,
        is_directory,
    )
}

// MARK: - BuiltInClientRules, ScanRule wildcards, ProjectSpaceHint

#[test]
fn built_in_client_rules_resolve_for_all_three_platforms() {
    let sandbox = TestSandbox::new("built-in-rules");
    for kind in [PlatformKind::Macos, PlatformKind::Windows, PlatformKind::Linux] {
        let adapter = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(kind));
        let guard = SafetyGuard::for_platform(adapter.clone());
        let profiles = BuiltInClientRules::profiles_for(adapter.as_ref(), Some(&guard));
        let min_expected = match kind {
            PlatformKind::Macos => 41,
            PlatformKind::Windows => 30,
            PlatformKind::Linux => 24,
        };
        assert!(
            profiles.len() >= min_expected,
            "expected >= {min_expected} profiles on {kind:?}, got {}",
            profiles.len()
        );
    }
}

#[test]
fn scan_rule_wildcard_resolution_matches_only_real_directories_and_rejects_unsafe_patterns() {
    let sandbox = TestSandbox::new("wildcard-rules");
    let ws1 = sandbox.create_dir("multica_workspaces");
    let ws2 = sandbox.create_dir("multica_workspaces_2");
    let ws2_cache = sandbox.create_dir("multica_workspaces_2/.skill-cache");
    sandbox.create_file("multica_workspaces_file", 16);
    #[cfg(unix)]
    {
        let outside = sandbox.create_dir("outside");
        std::os::unix::fs::symlink(&outside, sandbox.home.join("multica_workspaces_link"))
            .expect("symlink");
    }

    let platform = SandboxPlatformAdapter::new(sandbox.home.clone());
    let make_rule = |path: &str| ScanRule {
        id: "r1".into(),
        display_name: "r1".into(),
        path: path.into(),
        category: ScanCategory::Temporary,
        mode: ScanTargetMode::TaskWorkspaces,
        recommendation: CleanupRecommendation::ReviewSuggested,
        explanation: "test".into(),
        allowed_file_suffixes: vec![],
        is_session_archive: None,
        safety_profile: RuleSafetyProfile::Standard,
        workspace_max_depth: 2,
        exclude_dir_names: vec![],
        skip_hidden_dirs: true,
        any_markers: vec![],
        lock_files: vec![],
        worktree_subpath: None,
        workspace_completion: None,
        prompt_extraction: None,
        session_metadata: None,
        include_in_uninstall: true,
        from_plugin: false,
    };

    let matched = make_rule("multica_workspaces*").resolve_paths(&sandbox.home, &platform);
    let norm_matched: Vec<String> = matched.iter().map(|p| PlatformPath::normalize_path(p)).collect();
    assert_eq!(
        norm_matched,
        vec![
            PlatformPath::normalize_path(&ws1),
            PlatformPath::normalize_path(&ws2),
        ]
    );

    let nested = make_rule("multica_workspaces*/.skill-cache").resolve_paths(&sandbox.home, &platform);
    assert_eq!(nested.len(), 1);
    assert_eq!(
        PlatformPath::normalize_path(&nested[0]),
        PlatformPath::normalize_path(&ws2_cache)
    );

    // Unsafe patterns rejected
    assert!(make_rule("ab*").resolve_paths(&sandbox.home, &platform).is_empty());
    assert!(make_rule(".hidden*").resolve_paths(&sandbox.home, &platform).is_empty());
    assert!(make_rule("a*/b*").resolve_paths(&sandbox.home, &platform).is_empty());
}

#[test]
fn project_space_hint_extracts_containers_and_matches_date_buckets() {
    let hint = ProjectSpaceHint {
        kind: ProjectSpaceHintKind::WorkspaceContainer,
        component: "multica_workspaces".into(),
        bare_repository_component: Some(".repos".into()),
        container_depth: Some(1),
        strip_trailing_hex_hash: Some(true),
    };
    assert!(hint.is_valid());
    let (container, name) = hint
        .workspace_container("/Users/alice/multica_workspaces/ai-cleaner-e58b0856110a/task-1/workdir")
        .expect("workspace container");
    assert_eq!(container, "/Users/alice/multica_workspaces/ai-cleaner-e58b0856110a");
    assert_eq!(name, "ai-cleaner");
    assert!(hint.matches_bare_repository("/Users/alice/multica_workspaces/.repos/app.git"));
    assert!(hint.matches_workspace("/Users/alice/multica_workspaces_2/demo"));

    let date_hint = ProjectSpaceHint {
        kind: ProjectSpaceHintKind::DateBucket,
        component: "Codex".into(),
        bare_repository_component: None,
        container_depth: None,
        strip_trailing_hex_hash: None,
    };
    assert!(date_hint.is_valid());
    assert!(date_hint.matches_workspace("/Users/alice/Documents/Codex/2026-12-01/new-chat"));
    assert!(!date_hint.matches_workspace("/Users/alice/Documents/Codex/not-a-date/new-chat"));
}

// MARK: - DirectorySizer

#[test]
fn directory_sizer_counts_files_deduplicates_hard_links_captures_snapshot_and_detects_protected() {
    let sandbox = TestSandbox::new("sizer");
    let cache_dir = sandbox.create_dir("Library/Caches/Acme/data");
    let file_a = sandbox.create_file("Library/Caches/Acme/data/a.bin", 1_024);
    let file_b = sandbox.create_file("Library/Caches/Acme/data/sub/b.bin", 512);
    let hard_link = cache_dir.join("a-hardlink.bin");
    fs::hard_link(&file_a, &hard_link).expect("create hard link");

    #[cfg(unix)]
    {
        let external_dir = sandbox.create_dir("external-huge");
        sandbox.create_file("external-huge/big.bin", 20_000);
        std::os::unix::fs::symlink(&external_dir, cache_dir.join("loop-link")).expect("symlink");
    }

    let platform = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()));
    let guard = SafetyGuard::for_platform(platform.clone());
    let sizer = DirectorySizer::new(platform.clone());

    let result = sizer
        .inspect(
            &cache_dir,
            InspectOptions {
                safety_guard: Some(&guard),
                capture_snapshot: true,
                ..Default::default()
            },
        )
        .expect("inspect");

    assert!(result.is_directory);
    assert!(result.protected_descendant_reason.is_none());
    // Hard link bytes counted once (1024 + 512 = 1536), external symlink target NOT traversed!
    assert!(result.size_bytes >= 1_536 && result.size_bytes < 5_000);
    #[cfg(unix)]
    assert_eq!(result.file_count, 4); // a.bin + a-hardlink.bin + b.bin + loop-link
    #[cfg(not(unix))]
    assert_eq!(result.file_count, 3);

    let snap = result.cleanup_snapshot.expect("captured snapshot");
    assert!(snap.change_reason_detail(&cache_dir, platform.as_ref()).is_none());
    let _ = file_b;

    // Adding a protected file triggers protected_descendant_reason and drops snapshot
    sandbox.create_file("Library/Caches/Acme/data/auth.json", 32);
    let blocked = sizer
        .inspect(
            &cache_dir,
            InspectOptions {
                safety_guard: Some(&guard),
                capture_snapshot: true,
                ..Default::default()
            },
        )
        .expect("inspect blocked");
    assert!(blocked.protected_descendant_reason.is_some());
    assert!(blocked.cleanup_snapshot.is_none());

    // inspect_for_override blocks hard-protected auth.json inside directory
    let (_ovr_insp, ovr_decision) =
        DirectorySizer::inspect_for_override(&cache_dir, &guard, &|| false).expect("override");
    assert!(!ovr_decision.is_allowed());
}

// MARK: - MarkerRecencyActivityDetector

#[test]
fn marker_recency_activity_detector_checks_managed_marker_and_window() {
    let sandbox = TestSandbox::new("activity-guard");
    let platform = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()));
    let mut markers = HashSet::new();
    markers.insert(".multica-task".to_string());
    let detector = MarkerRecencyActivityDetector::new(platform, markers, 24);

    let now = FileTimestamp::from_secs(1_800_000_000);
    let recent = now.adding_secs(-3600);
    let old = now.adding_secs(-48 * 3600);

    let unmanaged = sandbox.create_dir("tasks/unmanaged");
    assert!(!detector.evaluate_activity(&unmanaged, Some(recent), now).is_active());

    let managed = sandbox.create_dir("tasks/managed");
    sandbox.create_file("tasks/managed/.multica-task", 4);
    let verdict = detector.evaluate_activity(&managed, Some(recent), now);
    assert!(verdict.is_active());
    assert_eq!(
        verdict.reasons[0].key,
        session_activity_reason_key::RECENT_ACTIVITY_WINDOW
    );
    assert!(!detector.evaluate_activity(&managed, Some(old), now).is_active());
}

// MARK: - TempDirectoryScanner

#[test]
fn temp_directory_scanner_classifies_layers_enforces_cooldown_ownership_and_locks() {
    let sandbox = TestSandbox::new("temp-scanner");
    let fake_sys_tmp = sandbox.create_dir("fake-sys-tmp");
    let fake_user_tmp = sandbox.create_dir("fake-user-tmp");

    // Layer 1: built-in client signature + fallback other-ai-temp + specificity check
    sandbox.create_file("fake-sys-tmp/opencode/run.log", 64);
    sandbox.create_file("fake-sys-tmp/cline-session/out.txt", 48);
    sandbox.create_file("fake-user-tmp/claude-desktop-temp/cache.bin", 96);

    // Layer 2: unattributed user file, dotfile (ignored), 0-byte file (ignored)
    sandbox.create_file("fake-sys-tmp/user-scratch.txt", 128);
    sandbox.create_file("fake-sys-tmp/.hidden-cache", 128);
    sandbox.create_file("fake-sys-tmp/empty-placeholder.tmp", 0);

    // Protected / skipped: other user's file, active lock dir, self-identifier dir
    let root_owned = sandbox.create_file("fake-sys-tmp/root-owned.log", 64);
    sandbox.create_file("fake-sys-tmp/claude-locked/.task_lock", 0);
    sandbox.create_file("fake-sys-tmp/claude-locked/work.log", 32);
    sandbox.create_file("fake-sys-tmp/ai-cleaner-self/state.log", 32);

    let now = FileTimestamp::now();
    // Advance reference_now by +48h so files created just now are treated as >24h old (Recommended)
    let reference_future = now.adding_secs(48 * 3600);

    let host_principal = HostPlatformAdapter::new().current_principal();
    let other_principal = match host_principal {
        Principal::Uid(0) => Principal::Uid(65_534),
        Principal::Uid(_) => Principal::Uid(0),
        Principal::Sid(_) => Principal::Sid("S-1-5-18".into()),
    };

    let adapter = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()));
    let root_owned_norm = PlatformPath::normalize_path(&adapter.resolve_symlinks(&root_owned));
    let guard = SafetyGuard::for_platform(adapter.clone());
    let scanner = TempDirectoryScanner::new(guard)
        .with_active_temp_path(None)
        .with_owner_resolver(Arc::new(move |path: &Path| {
            if PlatformPath::normalize_path(path) == root_owned_norm {
                Some(other_principal.clone())
            } else {
                None
            }
        }));

    let profiles = BuiltInClientRules::all_macos_profiles();

    let res = scanner.scan(
        Some(&fake_sys_tmp),
        Some(&fake_user_tmp),
        profiles,
        reference_future,
        &ExcludedItemMatcher::from_paths::<&str>(&[], None),
        &|| false,
    );

    assert_eq!(
        res.built_in_client_items
            .get("opencode")
            .map(|v| v.iter().map(|i| i.file_name.as_str()).collect::<Vec<_>>()),
        Some(vec!["opencode"])
    );
    assert_eq!(
        res.built_in_client_items
            .get("opencode")
            .unwrap()[0]
            .recommendation,
        CleanupRecommendation::Recommended
    );
    // Specificity: claude-desktop-temp matched built-in `claude-desktop` (prefix "claude-desktop")
    // over earlier `claude-code` (prefix "claude-")
    assert!(res.built_in_client_items.contains_key("claude-desktop"));
    assert!(!res.built_in_client_items.contains_key("claude-code"));
    // Fallback other-ai-temp
    assert_eq!(
        res.other_ai_temp_summary
            .as_ref()
            .map(|s| s.items.iter().map(|i| i.file_name.as_str()).collect::<Vec<_>>()),
        Some(vec!["cline-session"])
    );
    // Layer 2 unattributed: only user-scratch.txt (dotfile, empty, root-owned, locked, self-app skipped)
    let unattr = res.unattributed_temp_summary.as_ref().expect("unattributed summary");
    assert_eq!(
        unattr.items.iter().map(|i| i.file_name.as_str()).collect::<Vec<_>>(),
        vec!["user-scratch.txt"]
    );
    assert!(unattr.items[0].requires_individual_selection);
    assert_eq!(unattr.items[0].recommendation, CleanupRecommendation::ReviewSuggested);
    assert!(res.skipped_protected_count >= 3);

    // Recent scan (reference_now = now): Layer 1 items become ReviewSuggested + requires_individual_selection
    let recent_res = scanner.scan(
        Some(&fake_sys_tmp),
        None,
        profiles,
        now,
        &ExcludedItemMatcher::from_paths::<&str>(&[], None),
        &|| false,
    );
    let opencode_recent = &recent_res.built_in_client_items["opencode"][0];
    assert!(opencode_recent.is_recently_modified);
    assert!(opencode_recent.requires_individual_selection);
    assert_eq!(opencode_recent.recommendation, CleanupRecommendation::ReviewSuggested);
}

// MARK: - ScanReport::removing_trashed_items & TrashedItemMatcher

#[test]
fn scan_report_removing_updates_stats_pruning_sorting_and_nested_subpaths() {
    let sandbox = TestSandbox::new("report-remove");
    let now = FileTimestamp::from_secs(1_800_000_000);

    let dir_to_trash = sandbox.create_dir("cache/dir");
    let nested_child = sandbox.create_file("cache/dir/sub/nested.log", 300);
    let sibling_dir_file = sandbox.create_file("cache/dir2/keep.log", 400);
    let sibling_file = sandbox.create_file("cache/dir.log", 250);

    let client_a = make_profile("client-a", "Alpha Client", ProfileKind::BuiltInClient);
    let client_b = make_profile("client-b", "Beta Client", ProfileKind::BuiltInClient);
    let client_c = make_profile("client-c", "Gamma Client", ProfileKind::BuiltInClient);

    let dir_item = make_item(
        "client-a",
        "Alpha Client",
        dir_to_trash.clone(),
        5_000,
        true,
        ScanCategory::Cache,
        CleanupRecommendation::Recommended,
        now,
    );
    let nested_item = make_item(
        "client-a",
        "Alpha Client",
        nested_child,
        300,
        false,
        ScanCategory::Logs,
        CleanupRecommendation::Recommended,
        now,
    );
    let sibling_dir_item = make_item(
        "client-a",
        "Alpha Client",
        sibling_dir_file.clone(),
        400,
        false,
        ScanCategory::Logs,
        CleanupRecommendation::ReviewSuggested,
        now,
    );
    let sibling_file_item = make_item(
        "client-a",
        "Alpha Client",
        sibling_file.clone(),
        250,
        false,
        ScanCategory::Logs,
        CleanupRecommendation::Recommended,
        now,
    );
    let b_only = make_item(
        "client-b",
        "Beta Client",
        sandbox.home.join("client-b/cache.bin"),
        2_000,
        false,
        ScanCategory::Cache,
        CleanupRecommendation::Recommended,
        now,
    );
    let c_clean = make_item(
        "client-c",
        "Gamma Client",
        sandbox.home.join("client-c/tmp.log"),
        900,
        false,
        ScanCategory::Logs,
        CleanupRecommendation::Recommended,
        now,
    );
    let c_protected = make_item(
        "client-c",
        "Gamma Client",
        sandbox.home.join("client-c/auth.json"),
        128,
        false,
        ScanCategory::ProtectedData,
        CleanupRecommendation::NotRecommended,
        now,
    );

    let report = ScanReport::new(
        now,
        vec![
            ClientScanSummary::new(
                client_a,
                vec![dir_item.clone(), nested_item, sibling_dir_item, sibling_file_item],
                vec![],
                0,
            ),
            ClientScanSummary::new(client_b, vec![b_only.clone()], vec![], 0),
            ClientScanSummary::new(client_c, vec![c_clean.clone()], vec![c_protected.clone()], 0),
        ],
        31,
        3,
        2,
        None,
    );

    // Delete directory before removing from report to confirm ancestor resolution still works
    fs::remove_dir_all(&dir_to_trash).expect("remove dir");
    let updated = report.removing_trashed_items(&[dir_item, b_only, c_clean]);

    assert_eq!(
        updated.client_summaries.iter().map(|s| s.id()).collect::<Vec<_>>(),
        vec!["client-a", "client-c"]
    );
    assert_eq!(updated.detected_built_in_clients_count, 2);
    assert_eq!(updated.total_item_count, 2);
    assert_eq!(updated.recommended_size_bytes, 250);
    assert_eq!(updated.review_suggested_size_bytes, 400);
    assert_eq!(updated.total_size_bytes, 650);
    assert_eq!(updated.protected_size_bytes, 128);
    assert_eq!(updated.total_disk_footprint_bytes, 778);

    let after_prot = updated.removing_trashed_items(&[c_protected]);
    assert_eq!(
        after_prot.client_summaries.iter().map(|s| s.id()).collect::<Vec<_>>(),
        vec!["client-a"]
    );
    assert_eq!(after_prot.total_protected_item_count, 0);
}

// MARK: - Query, Selection, Progress, DiskCapacity

#[test]
fn query_selection_progress_and_disk_capacity_match_swift_contracts() {
    let now = FileTimestamp::from_secs(1_800_000_000);
    let old = now.adding_secs(-15 * 86_400);

    let mut i_cache = make_item(
        "cursor",
        "Cursor",
        PathBuf::from("/tmp/v10.0"),
        1_000,
        true,
        ScanCategory::Cache,
        CleanupRecommendation::Recommended,
        old,
    );
    i_cache.display_name = "v10.0".into();

    let mut i_log = make_item(
        "claude-code",
        "Claude Code",
        PathBuf::from("/tmp/v2.0"),
        500,
        false,
        ScanCategory::Logs,
        CleanupRecommendation::Recommended,
        now,
    );
    i_log.display_name = "v2.0".into();

    let mut i_session = make_item(
        "claude-code",
        "Claude Code",
        PathBuf::from("/tmp/sess.jsonl"),
        300,
        false,
        ScanCategory::Sessions,
        CleanupRecommendation::ReviewSuggested,
        old,
    );
    i_session.requires_individual_selection = true;

    let i_hard = make_item(
        "codex",
        "Codex",
        PathBuf::from("/tmp/auth.json"),
        64,
        false,
        ScanCategory::ProtectedData,
        CleanupRecommendation::NotRecommended,
        old,
    )
    .with_hard_protection("凭据受保护", None);

    let i_risk = make_item(
        "codex",
        "Codex",
        PathBuf::from("/tmp/plugin"),
        200,
        true,
        ScanCategory::ProtectedData,
        CleanupRecommendation::NotRecommended,
        old,
    );

    let items = vec![
        i_cache.clone(),
        i_log.clone(),
        i_session.clone(),
        i_hard.clone(),
        i_risk.clone(),
    ];

    // Natural sort
    let by_name = ScanItemSort::NameAscending.sort_items(&[i_cache.clone(), i_log.clone()]);
    assert_eq!(by_name[0].display_name, "v2.0");
    assert_eq!(by_name[1].display_name, "v10.0");

    // Age filter excludes non-cleanable items and recent items
    let age_filter = ScanItemFilter {
        age: ScanItemAge::OlderThan7Days,
        ..Default::default()
    };
    let old_items = age_filter.apply(&items, now, None);
    assert_eq!(old_items.len(), 2); // i_cache + i_session

    // Localized rule hint search
    let mut hint_filter = ScanItemFilter::default().with_search("english cache label");
    hint_filter.matching_rule_ids.insert(i_cache.rule_id.clone());
    assert_eq!(hint_filter.apply(&items, now, None).len(), 1);

    // Buckets & Selection
    let buckets = ScanItemBuckets::from_items(&items);
    assert_eq!(buckets.sections.len(), 3);
    assert_eq!(buckets.bulk_selectable.len(), 2); // i_cache + i_log

    assert_eq!(ScanItemSelection::toggle(&i_hard, false), SelectionToggle::Blocked);
    assert_eq!(ScanItemSelection::toggle(&i_risk, false), SelectionToggle::ConfirmRisk);
    assert_eq!(ScanItemSelection::toggle(&i_cache, false), SelectionToggle::Select);
    assert_eq!(ScanItemSelection::toggle(&i_cache, true), SelectionToggle::Deselect);

    let selected = ScanItemSelection::selecting(&items, &HashSet::new(), None);
    assert_eq!(selected.len(), 2);
    assert_eq!(
        ScanItemSelection::fully_selected_sections(&items, &selected),
        HashSet::from([CleanupRecommendation::Recommended])
    );

    let safe_buckets = ScanItemSelection::safe_buckets(&items);
    assert_eq!(
        safe_buckets.iter().map(|b| b.category).collect::<Vec<_>>(),
        vec![ScanCategory::Cache, ScanCategory::Logs]
    );
    assert_eq!(ScanItemSelection::preserved_session_count(&items), 1);

    // CleanupSelectionSummary puts risk items first and filters out hard-protected items
    let items_by_id: HashMap<String, CleanableItem> =
        items.iter().cloned().map(|i| (i.id.clone(), i)).collect();
    let sel_with_risk: HashSet<String> = [i_cache.id.clone(), i_risk.id.clone(), i_hard.id.clone()]
        .into_iter()
        .collect();
    let summary = CleanupSelectionSummary::new(&sel_with_risk, &items_by_id);
    assert_eq!(summary.items.len(), 2);
    assert_eq!(summary.items[0].id, i_risk.id);
    assert_eq!(summary.risk_items.len(), 1);
    assert_eq!(summary.total_bytes, 1_200);

    // ScanProgressEmitter
    let events = Arc::new(Mutex::new(Vec::new()));
    let events_ref = Arc::clone(&events);
    let emitter = ScanProgressEmitter::new(
        Arc::new(move |ev| events_ref.lock().unwrap().push(ev)),
        Duration::from_secs(60),
    );
    emitter.update_stage(ScanStage::ScanningClients);
    emitter.detect_client(ScanProgressClient {
        id: "cursor".into(),
        name: "Cursor".into(),
        symbol_name: "sparkles".into(),
        accent_token: "cursor".into(),
        kind: ProfileKind::BuiltInClient,
        state: ScanClientDetectionState::Detecting,
        cleanable_bytes: 0,
        item_count: 0,
        measured_seq: None,
    });
    emitter.measure_client(
        "cursor",
        "Cursor",
        "sparkles",
        "cursor",
        ProfileKind::BuiltInClient,
        1_000,
        3,
        false,
    );
    emitter.add_scan_stats(3, 1_000); // throttled
    emitter.flush();

    let captured = events.lock().unwrap();
    assert_eq!(captured.len(), 4);
    assert!(captured.last().unwrap().is_final);
    assert_eq!(captured.last().unwrap().clients[0].measured_seq, Some(0));
    assert_eq!(captured.last().unwrap().cleanable_bytes, 1_000);

    // StartupDiskCapacityReader & DiskUsageSnapshot
    assert!(DiskUsageSnapshot::new(0, 0).is_none());
    assert!(DiskUsageSnapshot::new(100, 101).is_none());
    let reader = StartupDiskCapacityReader::custom(PathBuf::from("/"), |_| Some((1_000, 250)));
    let snap = reader.read().expect("disk snapshot");
    assert_eq!(snap.used_bytes(), 750);
    assert!((snap.used_fraction() - 0.75).abs() < 1e-9);
}
