use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use aicleaner_core::models::{
    CleanableItem, CleanupRecommendation, ScanCategory, SessionActivityReason,
};
use aicleaner_core::platform::{
    FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformPath, SandboxPlatformAdapter,
    TrashError,
};
use aicleaner_core::safety::{
    FileCleanupSnapshot, SafetyGuard, TrashCleaner, TrashOptions, TrashPerforming,
};

struct TestSandbox {
    root: PathBuf,
    home: PathBuf,
}

impl TestSandbox {
    fn new(prefix: &str) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let raw_root = std::env::temp_dir().join(format!("aicl-rust-trash-{prefix}-{pid}-{id}"));
        let _ = fs::remove_dir_all(&raw_root);
        fs::create_dir_all(&raw_root).expect("create sandbox root");
        let root = HostPlatformAdapter::new().resolve_symlinks(&raw_root);
        let home = root.join("home");
        fs::create_dir_all(&home).expect("create sandbox home");
        Self { root, home }
    }

    fn create_dir(&self, rel: &str) -> PathBuf {
        let path = self.home.join(rel);
        fs::create_dir_all(&path).expect("create dir");
        path
    }

    fn create_file(&self, rel: &str, bytes: usize) -> PathBuf {
        let path = self.home.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(&path, vec![b'a'; bytes]).expect("write file");
        path
    }
}

impl Drop for TestSandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// 测试隔离替身：将目标移动到沙箱内部的模拟废纸篓目录，验证完整清理链路而不影响系统环境。
struct SandboxTrashPerformer {
    mock_trash_dir: PathBuf,
    failing_paths: Mutex<HashSet<String>>,
    trashed_input_paths: Mutex<Vec<String>>,
    counter: AtomicUsize,
}

impl SandboxTrashPerformer {
    fn new(mock_trash_dir: PathBuf) -> Self {
        fs::create_dir_all(&mock_trash_dir).expect("create mock trash dir");
        Self {
            mock_trash_dir,
            failing_paths: Mutex::new(HashSet::new()),
            trashed_input_paths: Mutex::new(Vec::new()),
            counter: AtomicUsize::new(0),
        }
    }

    fn fail_on(&self, path: &Path) {
        self.failing_paths
            .lock()
            .unwrap()
            .insert(PlatformPath::normalize_path(path));
    }

    fn trashed_inputs(&self) -> Vec<String> {
        self.trashed_input_paths.lock().unwrap().clone()
    }
}

impl TrashPerforming for SandboxTrashPerformer {
    fn trash_item(&self, path: &Path) -> Result<Option<PathBuf>, TrashError> {
        let norm = PlatformPath::normalize_path(path);
        self.trashed_input_paths.lock().unwrap().push(norm.clone());
        if self.failing_paths.lock().unwrap().contains(&norm) {
            return Err(TrashError::Failed("模拟磁盘权限或文件占用错误".into()));
        }
        let seq = self.counter.fetch_add(1, Ordering::Relaxed);
        let name = PlatformPath::last_path_component(&norm);
        let dest = self.mock_trash_dir.join(format!("{seq}-{name}"));
        fs::rename(path, &dest).map_err(|e| TrashError::Failed(e.to_string()))?;
        Ok(Some(dest))
    }
}

fn make_item(
    path: &Path,
    size_bytes: i64,
    is_directory: bool,
    recommendation: CleanupRecommendation,
) -> CleanableItem {
    let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(path));
    CleanableItem::new(
        "test-client",
        "Test Client",
        "test-rule",
        name.clone(),
        name,
        path.to_path_buf(),
        ScanCategory::Temporary,
        Some(recommendation),
        "测试用临时条目",
        size_bytes,
        1,
        FileTimestamp::now(),
        is_directory,
    )
}

#[test]
fn cleanup_sizes_and_validates_target_in_a_single_pass() {
    let sandbox = TestSandbox::new("single-pass");
    let file_count = 30usize;
    for index in 0..file_count {
        sandbox.create_file(
            &format!("Library/Caches/AcmeAI/ShaderCache/chunk-{index}.bin"),
            32,
        );
    }
    let cache_dir = sandbox.home.join("Library/Caches/AcmeAI/ShaderCache");

    let counts: Arc<Mutex<HashMap<String, usize>>> = Arc::new(Mutex::new(HashMap::new()));
    let counts_clone = Arc::clone(&counts);
    let mut adapter = SandboxPlatformAdapter::new(sandbox.home.clone());
    let base = Arc::new(HostPlatformAdapter::new());
    adapter.identity_override = Some(Arc::new(move |path: &Path| {
        let key = PlatformPath::normalize_path(path);
        *counts_clone.lock().unwrap().entry(key).or_insert(0) += 1;
        base.identity(path).map(Some)
    }));

    let platform: Arc<dyn PlatformAdapter> = Arc::new(adapter);
    let guard = SafetyGuard::new(Arc::clone(&platform), Some(sandbox.home.clone()), HashSet::new());
    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(guard, Some(performer));

    let mut item = make_item(
        &cache_dir,
        (file_count * 32) as i64,
        true,
        CleanupRecommendation::Recommended,
    );
    // Capture snapshot using uncounted host adapter so setup reads are not counted
    item.cleanup_snapshot =
        FileCleanupSnapshot::capture(&cache_dir, &HostPlatformAdapter::new());

    let empty_map = HashMap::new();
    let result = cleaner.trash_with_options(
        &[item],
        TrashOptions {
            scanned_snapshots: Some(&empty_map),
            ..Default::default()
        },
    );

    assert_eq!(result.trashed_count(), 1, "failed: {:?}, skipped: {:?}", result.failed_items, result.skipped_protected_items);
    assert_eq!(result.freed_bytes, (file_count * 32) as i64);

    let root_norm = PlatformPath::normalize_path(&cache_dir);
    let prefix = format!("{root_norm}/");
    let map = counts.lock().unwrap();
    let descendant_reads: Vec<usize> = map
        .iter()
        .filter(|(k, _)| k.starts_with(&prefix))
        .map(|(_, &v)| v)
        .collect();
    assert_eq!(descendant_reads.len(), file_count);
    // Exactly 2 reads per descendant: 1 during live safety+size walk, 1 during independent snapshot verify
    assert!(
        descendant_reads.iter().all(|&c| c == 2),
        "unexpected descendant read counts: {descendant_reads:?}"
    );
}

#[test]
fn trash_cleaner_moves_safe_items_and_calculates_actual_freed_bytes() {
    let sandbox = TestSandbox::new("moves-safe");
    let log_a = sandbox.create_file(".claude/debug/a.log", 1_500);
    let log_b = sandbox.create_file(".claude/debug/b.log", 2_500);

    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_home(sandbox.home.clone()),
        Some(performer.clone()),
    );

    // Deliberately pass stale sizeBytes to verify live bytes are counted
    let items = vec![
        make_item(&log_a, 100, false, CleanupRecommendation::Recommended),
        make_item(&log_b, 200, false, CleanupRecommendation::Recommended),
    ];

    let result = cleaner.trash(&items);
    assert_eq!(result.trashed_count(), 2);
    assert_eq!(result.freed_bytes, 4_000);
    assert!(result.skipped_protected_items.is_empty());
    assert!(result.failed_items.is_empty());
    assert!(!log_a.exists());
    assert!(!log_b.exists());
    for record in &result.trashed_items {
        let trash_path = record.resulting_trash_path.as_ref().expect("trash path");
        assert!(trash_path.exists());
    }
}

#[test]
fn trash_cleaner_blocks_protected_items_before_calling_performer() {
    let sandbox = TestSandbox::new("blocks-protected");
    let secret = sandbox.create_file(".codex/auth.json", 256);
    let contaminated_dir = sandbox.create_dir("custom-cache");
    sandbox.create_file("custom-cache/ok.tmp", 512);
    sandbox.create_file("custom-cache/user.sqlite", 1024);

    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_home(sandbox.home.clone()),
        Some(performer.clone()),
    );

    let result = cleaner.trash(&[
        make_item(&secret, 256, false, CleanupRecommendation::Recommended),
        make_item(
            &contaminated_dir,
            1536,
            true,
            CleanupRecommendation::Recommended,
        ),
    ]);

    assert_eq!(result.trashed_count(), 0);
    assert_eq!(result.freed_bytes, 0);
    assert_eq!(result.skipped_protected_items.len(), 2);
    assert!(
        performer.trashed_inputs().is_empty(),
        "performer must never be called after safety block"
    );
    assert!(secret.exists());
    assert!(contaminated_dir.exists());
}

#[test]
fn hard_protected_files_and_containing_directories_never_reach_trash() {
    let sandbox = TestSandbox::new("hard-protected");
    let client_sensitive_paths = [
        ".codex/auth.json",
        ".local/share/opencode/opencode.db",
        ".local/share/opencode/opencode.db-wal",
        ".codex/thread_history_1.sqlite-shm",
        ".workbuddy-ai/workbuddy.db-journal",
        "Library/Application Support/WorkDaddy/credit-usage.db",
        ".gemini/antigravity/conversation_summaries.db",
        "Library/Application Support/Cursor/state.vscdb-journal",
        "Library/Application Support/Cursor/Network/Cookies-wal",
        "Library/Application Support/Cursor/Local Storage/000001.ldb",
        ".workbuddy/security/session.dat",
        ".codeium/database/index.ldb",
        "Library/Application Support/WorkDaddy/accounts/account.dat",
        "keys/client.pem",
    ];
    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_home(sandbox.home.clone()),
        Some(performer.clone()),
    );

    for (idx, rel) in client_sensitive_paths.iter().enumerate() {
        let file = sandbox.create_file(rel, 64);
        let file_name = file.file_name().unwrap().to_str().unwrap();
        let path_protected_by_dir =
            matches!(file_name, "000001.ldb" | "session.dat" | "account.dat" | "index.ldb");
        let nested_file = if path_protected_by_dir {
            file.clone()
        } else {
            sandbox.create_file(&format!("plugins/case-{idx}/nested/{file_name}"), 64)
        };
        let directory = if path_protected_by_dir {
            nested_file.parent().unwrap().to_path_buf()
        } else {
            nested_file.parent().unwrap().parent().unwrap().to_path_buf()
        };

        for (target, is_dir) in [(&file, false), (&directory, true)] {
            for allow_override in [false, true] {
                let rec = if allow_override {
                    CleanupRecommendation::NotRecommended
                } else {
                    CleanupRecommendation::Recommended
                };
                let item = make_item(target, 64, is_dir, rec);
                let result = cleaner.trash_with_options(
                    &[item],
                    TrashOptions {
                        allow_not_recommended_override: allow_override,
                        ..Default::default()
                    },
                );
                assert_eq!(
                    result.skipped_protected_items.len(),
                    1,
                    "{rel}, is_dir={is_dir}, override={allow_override}"
                );
            }
        }
        assert!(file.exists(), "{rel} must stay untouched");
    }

    let system_paths = [
        ".ssh/id_rsa",
        ".gnupg/secring.gpg",
        "Library/Keychains/login.keychain-db",
        "runtime/daemon.sock",
    ];
    for rel in system_paths {
        let file = sandbox.create_file(rel, 64);
        for allow_override in [false, true] {
            let rec = if allow_override {
                CleanupRecommendation::NotRecommended
            } else {
                CleanupRecommendation::Recommended
            };
            let item = make_item(&file, 64, false, rec);
            let result = cleaner.trash_with_options(
                &[item],
                TrashOptions {
                    allow_not_recommended_override: allow_override,
                    ..Default::default()
                },
            );
            assert_eq!(result.skipped_protected_items.len(), 1, "{rel}");
        }
        assert!(file.exists());
    }
    assert!(performer.trashed_inputs().is_empty());
}

#[test]
fn url_cache_database_and_sidecars_remain_cleanable() {
    let sandbox = TestSandbox::new("url-cache-clean");
    for name in ["Cache.db", "Cache.db-wal", "Cache.db-shm", "Cache.db-journal"] {
        sandbox.create_file(&format!("Library/Caches/client/{name}"), 64);
    }
    let cache_dir = sandbox.home.join("Library/Caches/client");
    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_home(sandbox.home.clone()),
        Some(performer.clone()),
    );
    let item = make_item(&cache_dir, 256, true, CleanupRecommendation::Recommended);
    let result = cleaner.trash(&[item]);
    assert_eq!(result.trashed_count(), 1);
    assert_eq!(result.freed_bytes, 256);
    assert_eq!(performer.trashed_inputs().len(), 1);
}

#[test]
fn trash_cleaner_deduplicates_nested_items_and_isolates_failures() {
    let sandbox = TestSandbox::new("dedup-isolate");
    let parent_dir = sandbox.create_dir("cache-group");
    let child_file = sandbox.create_file("cache-group/inner.tmp", 1_000);
    let locked_file = sandbox.create_file("other-logs/locked.log", 700);

    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    performer.fail_on(&locked_file);
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_home(sandbox.home.clone()),
        Some(performer),
    );

    let result = cleaner.trash(&[
        make_item(&child_file, 1_000, false, CleanupRecommendation::Recommended),
        make_item(&parent_dir, 1_000, true, CleanupRecommendation::Recommended),
        make_item(&locked_file, 700, false, CleanupRecommendation::Recommended),
    ]);

    assert_eq!(result.trashed_count(), 1);
    assert_eq!(result.freed_bytes, 1_000);
    assert_eq!(result.failed_items.len(), 1);
    assert_eq!(
        PlatformPath::normalize_path(&result.failed_items[0].item.path),
        PlatformPath::normalize_path(&locked_file)
    );
    assert_eq!(
        result.failed_items[0]
            .reason_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("core.cleanup.trashFailed")
    );
    assert!(locked_file.exists());
}

#[test]
fn trash_cleaner_enforces_toctou_snapshot_and_active_session_override_semantics() {
    let sandbox = TestSandbox::new("toctou-and-session-guard");
    let session_dir = sandbox.create_dir("sessions/active-1");
    sandbox.create_file("sessions/active-1/a.log", 128);
    let platform = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()));
    let snapshot =
        FileCleanupSnapshot::capture(&session_dir, platform.as_ref()).expect("capture");

    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_platform(Arc::clone(&platform) as Arc<dyn PlatformAdapter>),
        Some(performer.clone()),
    );

    // Mutate content after scan
    sandbox.create_file("sessions/active-1/b.log", 256);

    // 1. Standard item fails TOCTOU check with itemModified
    let mut standard_item = make_item(
        &session_dir,
        128,
        true,
        CleanupRecommendation::ReviewSuggested,
    );
    standard_item.cleanup_snapshot = Some(snapshot.clone());
    let mut snapshots = HashMap::new();
    snapshots.insert(standard_item.id.clone(), snapshot.clone());
    let standard_res = cleaner.trash_with_options(
        &[standard_item],
        TrashOptions {
            scanned_snapshots: Some(&snapshots),
            ..Default::default()
        },
    );
    assert_eq!(standard_res.trashed_count(), 0);
    assert_eq!(standard_res.failed_items.len(), 1);
    assert_eq!(
        standard_res.failed_items[0]
            .reason_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("core.cleanup.itemModified")
    );

    // 2. Guarded active session without override is blocked and recorded in sessionGuard
    let mut guarded_item = make_item(
        &session_dir,
        128,
        true,
        CleanupRecommendation::NotRecommended,
    );
    guarded_item.cleanup_snapshot = Some(snapshot.clone());
    guarded_item.session_activity_guard_reasons = Some(vec![SessionActivityReason {
        key: "recentActivityWindow".into(),
        detail: Some("24".into()),
        message: None,
    }]);
    let blocked_res = cleaner.trash(&[guarded_item.clone()]);
    assert_eq!(blocked_res.trashed_count(), 0);
    assert_eq!(blocked_res.session_guard.guarded_active_session_count, 1);
    assert_eq!(
        blocked_res.skipped_protected_items[0]
            .reason_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("safety.sessionGuard.guardedBlocked")
    );

    // 3. Guarded active session WITH explicit override tolerates descendant mutation (root unchanged)
    let mut override_snapshots = HashMap::new();
    override_snapshots.insert(guarded_item.id.clone(), snapshot);
    let override_res = cleaner.trash_with_options(
        &[guarded_item],
        TrashOptions {
            allow_not_recommended_override: true,
            scanned_snapshots: Some(&override_snapshots),
            ..Default::default()
        },
    );
    assert_eq!(override_res.trashed_count(), 1);
    assert_eq!(override_res.freed_bytes, 128 + 256);
    assert_eq!(override_res.session_guard.overridden_active_session_count, 1);
}

#[test]
fn trash_cleaner_enforces_project_protection_exclusions_and_active_locks() {
    let sandbox = TestSandbox::new("hooks-and-locks");
    let proj_file = sandbox.create_file("cache/proj.tmp", 64);
    let excl_file = sandbox.create_file("cache/excl.tmp", 64);
    let locked_dir = sandbox.create_dir("tasks/running-task");
    sandbox.create_file("tasks/running-task/.task_lock", 0);

    let mut adapter = SandboxPlatformAdapter::new(sandbox.home.clone());
    adapter.active_lock_override = Some(Arc::new(|path: &Path| {
        path.file_name().and_then(|n| n.to_str()) == Some(".task_lock")
    }));
    let platform: Arc<dyn PlatformAdapter> = Arc::new(adapter);
    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_platform(platform),
        Some(performer.clone()),
    );

    let item_proj = make_item(&proj_file, 64, false, CleanupRecommendation::Recommended);
    let item_excl = make_item(&excl_file, 64, false, CleanupRecommendation::Recommended);
    let mut item_locked = make_item(&locked_dir, 64, true, CleanupRecommendation::Recommended);
    item_locked.active_lock_file_names = vec![".task_lock".into()];

    let proj_path = item_proj.path.clone();
    let proj_blocks = |it: &CleanableItem| it.path == proj_path;
    let excl_blocks = |p: &Path, _is_dir: bool| {
        PlatformPath::normalize_path(p) == PlatformPath::normalize_path(&excl_file)
    };

    let result = cleaner.trash_with_options(
        &[item_proj, item_excl, item_locked],
        TrashOptions {
            project_protection_blocks: Some(&proj_blocks),
            excluded_blocks: Some(&excl_blocks),
            ..Default::default()
        },
    );

    assert_eq!(result.trashed_count(), 0);
    assert_eq!(result.skipped_protected_items.len(), 3);
    assert_eq!(result.session_guard.running_lock_blocked_count, 1);
    assert!(performer.trashed_inputs().is_empty());

    let keys: HashSet<&str> = result
        .skipped_protected_items
        .iter()
        .filter_map(|f| f.reason_message.as_ref().map(|m| m.key.as_str()))
        .collect();
    assert!(keys.contains("core.projectProtected"));
    assert!(keys.contains("core.cleanup.excluded"));
    assert!(keys.contains("safety.workspace.activeTaskLock"));
}

#[cfg(target_os = "macos")]
#[test]
fn system_trash_performer_uses_real_macos_trash_on_isolated_temp_file() {
    use aicleaner_core::safety::SystemTrashPerformer;

    let sandbox = TestSandbox::new("real-macos-trash");
    let temp_file = sandbox.create_file("real-trash-smoke/ephemeral.tmp", 2_048);
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_home(sandbox.home.clone()),
        Some(Arc::new(SystemTrashPerformer::new())),
    );
    let result = cleaner.trash(&[make_item(
        &temp_file,
        2_048,
        false,
        CleanupRecommendation::Recommended,
    )]);

    let trashed_path = result
        .trashed_items
        .first()
        .and_then(|r| r.resulting_trash_path.clone());

    // Always clean up the test artifact from Trash even if an assertion below fails
    struct TrashGuard(Option<PathBuf>);
    impl Drop for TrashGuard {
        fn drop(&mut self) {
            if let Some(ref p) = self.0 {
                let _ = fs::remove_file(p);
            }
        }
    }
    let _cleanup = TrashGuard(trashed_path.clone());

    assert_eq!(result.trashed_count(), 1);
    assert_eq!(result.freed_bytes, 2_048);
    assert!(!temp_file.exists());
    let trash_loc = trashed_path.expect("macOS trash returns resulting location");
    assert!(trash_loc.exists());
}

#[test]
fn trash_cleaner_fails_closed_for_worktree_item_when_worktree_hook_is_missing() {
    let sandbox = TestSandbox::new("worktree-fail-closed");
    let wt_dir = sandbox.create_dir("repo-worktrees/feature-a");
    sandbox.create_file("repo-worktrees/feature-a/README.md", 128);

    let performer = Arc::new(SandboxTrashPerformer::new(sandbox.root.join("MockTrash")));
    let cleaner = TrashCleaner::new(
        SafetyGuard::for_home(sandbox.home.clone()),
        Some(performer.clone()),
    );

    let mut wt_item = make_item(&wt_dir, 128, true, CleanupRecommendation::ReviewSuggested);
    wt_item.worktree_subpath = Some("feature-a".to_string());

    let result = cleaner.trash_with_options(
        &[wt_item],
        TrashOptions {
            worktree_hook: None,
            ..Default::default()
        },
    );

    assert_eq!(result.trashed_count(), 0);
    assert_eq!(result.skipped_protected_items.len(), 1);
    assert_eq!(
        result.skipped_protected_items[0]
            .reason_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("core.worktree.unverifiedBlocked")
    );
    assert!(wt_dir.exists(), "worktree must never be trashed without hook verification");
}
