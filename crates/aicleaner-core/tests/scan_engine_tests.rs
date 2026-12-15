use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use aicleaner_core::models::{
    CleanupRecommendation, GitWorktreeInfo, RuleSafetyProfile, ScanCategory, ScanTargetMode,
    SessionProjectEvidence,
};
use aicleaner_core::platform::{
    FileTimestamp, PlatformAdapter, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::rules::{
    AIClientProfile, BuiltInClientRules, ProfileKind, ScanRule, WorkspaceCompletionRule,
};
use aicleaner_core::safety::SafetyGuard;
use aicleaner_core::scan::{
    MarkerRecencyActivityDetector, ProjectSessionCatalog, ScanEngine, ScanPerforming,
    ScanProgressEvent, ScanRequest, ScanStage, SessionActivityGuard, SessionProjectID,
    TempDirectoryScanner, WorktreeScanHook,
};
use aicleaner_core::storage::ExcludedItemRecord;
use aicleaner_core::utilities::generate_uuid_v4;

struct ScanSandbox {
    root: PathBuf,
    platform: Arc<SandboxPlatformAdapter>,
    safety_guard: SafetyGuard,
}

impl ScanSandbox {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("aicleaner-scan-test-{}", generate_uuid_v4()));
        let home = root.join("home");
        let data = root.join("data");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        let mut sandbox = SandboxPlatformAdapter::new(home);
        sandbox.custom_user_data_directory = Some(data);
        let platform = Arc::new(sandbox);
        let safety_guard = SafetyGuard::new(platform.clone(), None, HashSet::new());
        Self {
            root,
            platform,
            safety_guard,
        }
    }

    fn home(&self) -> PathBuf {
        self.platform.home_directory()
    }

    fn write(&self, rel: &str, content: &[u8]) -> PathBuf {
        let path = self.home().join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&path, content).unwrap();
        path
    }
}

impl Drop for ScanSandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

struct StubWorktreeHook {
    by_path: HashMap<String, GitWorktreeInfo>,
    git_markers: HashSet<String>,
}

impl WorktreeScanHook for StubWorktreeHook {
    fn inspect_worktree(&self, path: &Path, _check_dirty_status: bool) -> Option<GitWorktreeInfo> {
        let key = PlatformPath::normalize_path(path);
        self.by_path.get(&key).cloned()
    }

    fn may_contain_git_metadata(&self, path: &Path) -> bool {
        let key = PlatformPath::normalize_path(path);
        self.git_markers.contains(&key)
    }
}

#[test]
fn scan_engine_discovers_claude_and_codex_sessions_exact_artifacts_and_progress_events() {
    let sb = ScanSandbox::new();
    let codex_id = "11111111-1111-4111-8111-111111111111";
    let indexed_id = "22222222-2222-4222-8222-222222222222";
    let conflicting_id = "33333333-3333-4333-8333-333333333333";

    let codex_file = sb.write(
        &format!(".codex/sessions/2026/01/rollout-2026-01-01T00-00-00-{codex_id}.jsonl"),
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{codex_id}\",\"cwd\":\"/work/products/./demo/\"}}}}\n"
        )
        .as_bytes(),
    );
    let codex_img = sb.write(
        &format!(".codex/generated_images/{codex_id}/image.png"),
        b"0123456789abcdef",
    );
    let claude_indexed = sb.write(
        &format!(".claude/projects/-Users-test-demo/{indexed_id}.jsonl"),
        b"{\"type\":\"assistant\"}\n",
    );
    let claude_conflict = sb.write(
        &format!(".claude/projects/-Users-test-demo/{conflicting_id}.jsonl"),
        b"{\"type\":\"user\",\"cwd\":\"/other/demo\"}\n",
    );
    sb.write(
        ".claude/projects/-Users-test-demo/sessions-index.json",
        format!(
            r#"{{"entries":[{{"sessionId":"{indexed_id}","projectPath":"/work/products/demo"}},{{"sessionId":"{conflicting_id}","projectPath":"/work/products/demo"}}]}}"#
        )
        .as_bytes(),
    );
    let claude_backup = sb.write(
        &format!(".claude/file-history/{indexed_id}/snapshot"),
        b"snapshot-bytes",
    );

    let profiles: Vec<AIClientProfile> = BuiltInClientRules::profiles_for(
        sb.platform.as_ref(),
        Some(&sb.safety_guard),
    )
    .into_iter()
    .filter(|p| matches!(p.id.as_str(), "claude-code" | "codex"))
    .collect();

    let events: Arc<Mutex<Vec<ScanProgressEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let events_sink = Arc::clone(&events);
    let handler = Arc::new(move |ev: ScanProgressEvent| {
        events_sink.lock().unwrap().push(ev);
    });

    let engine = ScanEngine::with_temp_roots(
        sb.platform.clone(),
        Some(sb.home()),
        Some(profiles),
        Some(sb.safety_guard.clone()),
        None,
        None,
        None,
    );
    let report = engine.scan_with_request(ScanRequest {
        on_progress: Some(handler),
        ..ScanRequest::default()
    });

    assert_eq!(report.detected_built_in_clients_count, 2);
    let catalog = ProjectSessionCatalog::from_items(&report.project_items);
    let projects: HashMap<_, HashSet<String>> = catalog
        .projects
        .iter()
        .map(|p| {
            (
                p.id.clone(),
                p.sessions
                    .iter()
                    .map(|s| PlatformPath::normalize_path(&s.path))
                    .collect(),
            )
        })
        .collect();

    let demo_set = &projects[&SessionProjectID::Workspace("/work/products/demo".to_string())];
    assert!(demo_set.contains(&PlatformPath::normalize_path(&codex_file)));
    assert!(demo_set.contains(&PlatformPath::normalize_path(&claude_indexed)));
    assert!(projects[&SessionProjectID::Unidentified]
        .contains(&PlatformPath::normalize_path(&claude_conflict)));

    // Exact artifacts attach only to their matching session.
    let codex_item = report
        .all_items()
        .into_iter()
        .find(|i| PlatformPath::normalize_path(&i.path) == PlatformPath::normalize_path(&codex_file))
        .expect("codex session item");
    let codex_artifacts = catalog.artifacts_for(&codex_item);
    assert_eq!(codex_artifacts.len(), 1);
    assert_eq!(
        PlatformPath::normalize_path(&codex_artifacts[0].path),
        PlatformPath::normalize_path(codex_img.parent().unwrap())
    );

    let claude_item = report
        .all_items()
        .into_iter()
        .find(|i| {
            PlatformPath::normalize_path(&i.path) == PlatformPath::normalize_path(&claude_indexed)
        })
        .expect("claude indexed session");
    assert_eq!(
        claude_item.project_evidence,
        Some(SessionProjectEvidence::ExactIndex("/work/products/demo".to_string()))
    );
    let claude_artifacts = catalog.artifacts_for(&claude_item);
    assert_eq!(claude_artifacts.len(), 1);
    assert_eq!(
        PlatformPath::normalize_path(&claude_artifacts[0].path),
        PlatformPath::normalize_path(claude_backup.parent().unwrap())
    );

    // Progress events advance through all stages and end with `is_final: true`.
    let recorded = events.lock().unwrap();
    assert!(!recorded.is_empty());
    assert!(recorded.iter().any(|e| e.stage == ScanStage::ScanningClients));
    assert!(recorded.iter().any(|e| e.stage == ScanStage::TallyingCleanableSpace));
    assert!(recorded.last().unwrap().is_final);
}

#[test]
fn scan_engine_task_workspaces_activity_guard_temp_scanner_and_exclusions() {
    let sb = ScanSandbox::new();
    let now = FileTimestamp::now().adding_secs(48 * 3600);

    // 1. Task workspaces:
    // - `completed-task` has `.git` regular file + `.done.json` marker -> clean completed worktree
    // - `dirty-task` has `.git` regular file -> dirty + unmerged worktree (requires individual selection)
    // - `locked-task` has `.git` regular file -> locked worktree (skipped completely)
    // - `active-task` has `.git` regular file + recent `.active_marker` -> caught by SessionActivityGuard
    // - `main-repo` has `.git/` DIRECTORY -> must NOT match `.git` marker!
    let completed = sb.home().join("workspaces/proj-a/completed-task");
    sb.write("workspaces/proj-a/completed-task/.git", b"gitdir: /repo/.git/worktrees/c\n");
    sb.write(
        "workspaces/proj-a/completed-task/.done.json",
        br#"{"title":"Shipped Feature"}"#,
    );

    let dirty = sb.home().join("workspaces/proj-a/dirty-task");
    sb.write("workspaces/proj-a/dirty-task/.git", b"gitdir: /repo/.git/worktrees/d\n");
    sb.write("workspaces/proj-a/dirty-task/code.rs", b"fn main() {}");

    let locked = sb.home().join("workspaces/proj-a/locked-task");
    sb.write("workspaces/proj-a/locked-task/.git", b"gitdir: /repo/.git/worktrees/l\n");
    sb.write("workspaces/proj-a/locked-task/file.txt", b"locked");

    let active = sb.home().join("workspaces/proj-a/active-task");
    sb.write("workspaces/proj-a/active-task/.git", b"gitdir: /repo/.git/worktrees/a\n");
    sb.write("workspaces/proj-a/active-task/.active_marker", b"running");

    // Main repo with `.git/` directory (NOT a regular pointer file).
    std::fs::create_dir_all(sb.home().join("workspaces/proj-a/main-repo/.git")).unwrap();
    sb.write("workspaces/proj-a/main-repo/README.md", b"hello");

    let mut hook_map = HashMap::new();
    hook_map.insert(
        PlatformPath::normalize_path(&completed),
        GitWorktreeInfo {
            worktree_path: completed.clone(),
            git_dir_path: PathBuf::from("/repo/.git/worktrees/c"),
            common_git_dir_path: PathBuf::from("/repo/.git"),
            is_locked: false,
            has_uncommitted_changes: Some(false),
            has_unmerged_commits: Some(false),
            registration_identity: None,
        },
    );
    hook_map.insert(
        PlatformPath::normalize_path(&dirty),
        GitWorktreeInfo {
            worktree_path: dirty.clone(),
            git_dir_path: PathBuf::from("/repo/.git/worktrees/d"),
            common_git_dir_path: PathBuf::from("/repo/.git"),
            is_locked: false,
            has_uncommitted_changes: Some(true),
            has_unmerged_commits: Some(true),
            registration_identity: None,
        },
    );
    hook_map.insert(
        PlatformPath::normalize_path(&locked),
        GitWorktreeInfo {
            worktree_path: locked.clone(),
            git_dir_path: PathBuf::from("/repo/.git/worktrees/l"),
            common_git_dir_path: PathBuf::from("/repo/.git"),
            is_locked: true,
            has_uncommitted_changes: Some(false),
            has_unmerged_commits: Some(false),
            registration_identity: None,
        },
    );
    hook_map.insert(
        PlatformPath::normalize_path(&active),
        GitWorktreeInfo {
            worktree_path: active.clone(),
            git_dir_path: PathBuf::from("/repo/.git/worktrees/a"),
            common_git_dir_path: PathBuf::from("/repo/.git"),
            is_locked: false,
            has_uncommitted_changes: Some(false),
            has_unmerged_commits: Some(false),
            registration_identity: None,
        },
    );

    let profile = AIClientProfile {
        id: "demo-agent".to_string(),
        name: "Demo Agent".to_string(),
        symbol_name: "sparkles".to_string(),
        accent_token: "demo-agent".to_string(),
        description: "Demo".to_string(),
        protected_summary: "Protected".to_string(),
        rules: vec![ScanRule {
            id: "demo-workspaces".to_string(),
            display_name: "Task Workspaces".to_string(),
            path: PlatformPath::normalize_path(&sb.home().join("workspaces")),
            category: ScanCategory::Custom,
            mode: ScanTargetMode::TaskWorkspaces,
            recommendation: CleanupRecommendation::ReviewSuggested,
            explanation: "Task sandbox".to_string(),
            allowed_file_suffixes: Vec::new(),
            is_session_archive: None,
            safety_profile: RuleSafetyProfile::EphemeralWorkspace,
            workspace_max_depth: 2,
            exclude_dir_names: Vec::new(),
            skip_hidden_dirs: true,
            any_markers: vec![".git".to_string()],
            lock_files: Vec::new(),
            worktree_subpath: Some(".".to_string()),
            workspace_completion: Some(WorkspaceCompletionRule {
                marker_file: ".done.json".to_string(),
                title_keys: vec!["title".to_string()],
            }),
            prompt_extraction: None,
            session_metadata: None,
            include_in_uninstall: true,
            from_plugin: false,
        }],
        temp_signatures: vec![aicleaner_core::rules::TempSignatureMatcher::Prefix(
            "demo-agent-".to_string(),
        )],
        kind: ProfileKind::BuiltInClient,
        repo_worktree_paths: Vec::new(),
        project_space_hints: Vec::new(),
        temp_lock_markers: Vec::new(),
        session_index_adapter: None,
    };

    // Temp root inside sandbox home so Windows `otherUserProfile` policy allows it
    // when `std::env::temp_dir()` lives under `C:\Users\<runner>\AppData\Local\Temp`.
    let sys_tmp = sb.home().join("sys_tmp");
    std::fs::create_dir_all(&sys_tmp).unwrap();
    let tmp_entry = sys_tmp.join("demo-agent-old.tmp");
    std::fs::write(&tmp_entry, b"temp-payload").unwrap();
    // Since `now` is 1_800_000_000 (year ~2027), any file created right now is older than `now - 24h`!
    // For active_marker recency test, set guard window wide enough or set `now` right after file creation:
    // Actually use real current time for `active-task` by making `now` = FileTimestamp::now() + 2 days
    // and using a custom stub guard for deterministic `active-task` detection.
    struct ActiveByNameGuard;
    impl SessionActivityGuard for ActiveByNameGuard {
        fn evaluate_activity(
            &self,
            path: &Path,
            _modified_at: Option<FileTimestamp>,
            _reference_now: FileTimestamp,
        ) -> aicleaner_core::scan::SessionActivityVerdict {
            if path.file_name().and_then(|n| n.to_str()) == Some("active-task") {
                aicleaner_core::scan::SessionActivityVerdict {
                    reasons: vec![aicleaner_core::models::SessionActivityReason {
                        key: "managedMarker".to_string(),
                        detail: Some(".active_marker".to_string()),
                        message: None,
                    }],
                }
            } else {
                aicleaner_core::scan::SessionActivityVerdict::inactive()
            }
        }
    }

    // Also sanity-check MarkerRecencyActivityDetector directly on `active`.
    let marker_detector = MarkerRecencyActivityDetector::new(
        sb.platform.clone(),
        [".active_marker".to_string()].into_iter().collect(),
        24,
    );
    let real_now = FileTimestamp::now();
    assert!(marker_detector
        .evaluate_activity(&active, Some(real_now), real_now)
        .is_active());

    let mut guards: HashMap<String, Arc<dyn SessionActivityGuard>> = HashMap::new();
    guards.insert("demo-agent".to_string(), Arc::new(ActiveByNameGuard));

    let engine = ScanEngine::with_temp_roots(
        sb.platform.clone(),
        Some(sb.home()),
        Some(vec![profile]),
        Some(sb.safety_guard.clone()),
        Some(sys_tmp),
        None,
        None,
    )
    .with_fixed_now(Some(now))
    .with_session_activity_guards(guards)
    .with_worktree_hook(Arc::new(StubWorktreeHook {
        by_path: hook_map,
        git_markers: HashSet::new(),
    }));

    let report = engine.scan();
    assert_eq!(report.client_summaries.len(), 1);
    let summary = &report.client_summaries[0];

    // Cleanable items: `completed-task`, `dirty-task`, and attributed `demo-agent-old.tmp`.
    // `locked-task` was skipped (counted in skipped_protected_count), `main-repo` ignored, `active-task` guarded!
    let cleanable_names: HashSet<String> = summary.items.iter().map(|i| i.file_name.clone()).collect();
    assert!(cleanable_names.contains("completed-task"));
    assert!(cleanable_names.contains("dirty-task"));
    assert!(cleanable_names.contains("demo-agent-old.tmp"));
    assert!(!cleanable_names.contains("locked-task"));
    assert!(!cleanable_names.contains("main-repo"));
    assert!(!cleanable_names.contains("active-task"));
    assert!(summary.skipped_protected_count >= 1);

    let completed_item = summary.items.iter().find(|i| i.file_name == "completed-task").unwrap();
    assert!(!completed_item.requires_individual_selection);
    assert_eq!(
        completed_item.safety_note_message.as_ref().map(|m| m.key.as_str()),
        Some("core.workspace.completedWorktree")
    );
    assert!(completed_item.display_name.contains("Shipped Feature"));

    let dirty_item = summary.items.iter().find(|i| i.file_name == "dirty-task").unwrap();
    assert!(dirty_item.requires_individual_selection);
    assert_eq!(
        dirty_item.safety_note_message.as_ref().map(|m| m.key.as_str()),
        Some("core.workspace.dirtyAndUnmerged")
    );

    // Guarded active session moved to `protected_items` with no hardProtectionReason (user can override).
    assert_eq!(summary.protected_items.len(), 1);
    let guarded = &summary.protected_items[0];
    assert_eq!(guarded.file_name, "active-task");
    assert_eq!(guarded.recommendation, CleanupRecommendation::NotRecommended);
    assert!(guarded.hard_protection_reason.is_none());
    assert_eq!(
        guarded.safety_note_message.as_ref().map(|m| m.key.as_str()),
        Some("core.sessionGuard.protectedItemNote")
    );

    // Excluding `dirty-task` removes it cleanly from the report.
    let excl = ExcludedItemRecord::from_item(dirty_item, now);
    let filtered_report = engine.scan_excluded(&[excl]);
    assert!(!filtered_report
        .all_items()
        .iter()
        .any(|i| i.file_name == "dirty-task"));

    // Cancellation stops scan cleanly.
    let cancelled = AtomicBool::new(true);
    let cancel_report = engine.scan_with_request(ScanRequest {
        is_cancelled: &|| cancelled.load(Ordering::Relaxed),
        ..ScanRequest::default()
    });
    assert_eq!(cancel_report.total_item_count, 0);

    // Touch TempDirectoryScanner constant to keep import intentional.
    assert_eq!(TempDirectoryScanner::OTHER_AI_TEMP_CLIENT_ID, "other-ai-temp");
}
