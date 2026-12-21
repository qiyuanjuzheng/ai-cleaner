use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aicleaner_core::models::{CleanupRecommendation, RuleSafetyProfile};
use aicleaner_core::platform::{
    FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::process::{ProcessLaunching, ProcessRunResult};
use aicleaner_core::rules::BuiltInClientRules;
use aicleaner_core::safety::{PlatformTrashPerformer, SafetyGuard, TrashCleaner, TrashOptions};
use aicleaner_core::scan::{
    DefaultWorktreeCleanupHook, DefaultWorktreeScanHook, DirectorySizer, GitWorktreeService,
    ProjectSpaceID, RepoWorktreeScanner, ScanEngine, ScanPerforming, ScanRequest, WorktreeScanHook,
};
use aicleaner_core::storage::{ExcludedItemMatcher, RepoRoot};
use aicleaner_core::utilities::generate_uuid_v4;

struct WorktreeTestEnv {
    root: PathBuf,
    home: PathBuf,
    trash: PathBuf,
}

impl WorktreeTestEnv {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "aicleaner-wt-{tag}-{}",
            generate_uuid_v4()
        ));
        let home = root.join("home");
        let trash = root.join("mock-trash");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&trash).unwrap();
        Self { root, home, trash }
    }

    fn platform(&self) -> Arc<dyn PlatformAdapter> {
        let mut sb = SandboxPlatformAdapter::new(self.home.clone());
        sb.custom_user_data_directory = Some(self.home.join(".aicleaner-data"));
        sb.mock_trash_directory = Some(self.trash.clone());
        Arc::new(sb)
    }

    fn canonical_norm(&self, p: &Path) -> String {
        let norm = PlatformPath::normalize_path(p);
        #[cfg(target_os = "macos")]
        {
            for alias in ["/var", "/tmp"] {
                if norm == alias || norm.starts_with(&format!("{alias}/")) {
                    return format!("/private{norm}");
                }
            }
        }
        norm
    }

    /// Creates a real filesystem Git main repo structure (`.git/HEAD`, `.git/worktrees/`).
    fn create_main_repo(&self, rel: &str) -> (PathBuf, PathBuf) {
        let repo = self.home.join(rel);
        let dot_git = repo.join(".git");
        fs::create_dir_all(dot_git.join("worktrees")).unwrap();
        fs::write(dot_git.join("HEAD"), b"ref: refs/heads/main\n").unwrap();
        fs::write(repo.join("README.md"), b"main repo\n").unwrap();
        (repo, dot_git)
    }

    /// Links a valid Git worktree checkout bidirectionally with `<common_git_dir>/worktrees/<name>`.
    fn add_linked_worktree(
        &self,
        common_git_dir: &Path,
        wt_name: &str,
        checkout_rel: &str,
        head_ref: &str,
    ) -> (PathBuf, PathBuf) {
        let checkout = self.home.join(checkout_rel);
        let reg_dir = common_git_dir.join("worktrees").join(wt_name);
        fs::create_dir_all(&checkout).unwrap();
        fs::create_dir_all(&reg_dir).unwrap();

        let reg_norm = self.canonical_norm(&reg_dir);
        let checkout_dot_git_norm = format!("{}/.git", self.canonical_norm(&checkout));

        fs::write(checkout.join(".git"), format!("gitdir: {reg_norm}\n")).unwrap();
        fs::write(checkout.join("work.txt"), b"worktree payload bytes\n").unwrap();
        fs::write(reg_dir.join("commondir"), b"../..\n").unwrap();
        fs::write(reg_dir.join("gitdir"), format!("{checkout_dot_git_norm}\n")).unwrap();
        fs::write(reg_dir.join("HEAD"), format!("{head_ref}\n")).unwrap();
        (checkout, reg_dir)
    }
}

impl Drop for WorktreeTestEnv {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct MockGitLauncher {
    calls: Mutex<Vec<(Vec<String>, BTreeMap<String, String>)>>,
    dirty_output: String,
    unmerged_output: String,
    filter_configured: bool,
    prune_ok: bool,
}

impl MockGitLauncher {
    fn new(dirty: bool, unmerged: bool) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            dirty_output: if dirty {
                " M work.txt\n".to_string()
            } else {
                String::new()
            },
            unmerged_output: if unmerged {
                "deadbeef1234567890deadbeef1234567890abcd\n".to_string()
            } else {
                String::new()
            },
            filter_configured: false,
            prune_ok: true,
        })
    }
}

impl ProcessLaunching for MockGitLauncher {
    fn run(
        &self,
        _executable: &Path,
        arguments: &[String],
        environment: &BTreeMap<String, String>,
        _timeout: Duration,
        _output_limit: usize,
    ) -> Option<ProcessRunResult> {
        self.calls
            .lock()
            .unwrap()
            .push((arguments.to_vec(), environment.clone()));

        if arguments.iter().any(|a| a == "config") {
            return Some(ProcessRunResult {
                exit_code: if self.filter_configured { 0 } else { 1 },
                standard_output: if self.filter_configured {
                    "filter.lfs.clean\n".to_string()
                } else {
                    String::new()
                },
                standard_error: String::new(),
                timed_out: false,
            });
        }
        if arguments.iter().any(|a| a == "status") {
            return Some(ProcessRunResult {
                exit_code: 0,
                standard_output: self.dirty_output.clone(),
                standard_error: String::new(),
                timed_out: false,
            });
        }
        if arguments.iter().any(|a| a == "rev-list") {
            return Some(ProcessRunResult {
                exit_code: 0,
                standard_output: self.unmerged_output.clone(),
                standard_error: String::new(),
                timed_out: false,
            });
        }
        if arguments.iter().any(|a| a == "prune") {
            return Some(ProcessRunResult {
                exit_code: if self.prune_ok { 0 } else { 1 },
                standard_output: String::new(),
                standard_error: String::new(),
                timed_out: false,
            });
        }
        None
    }
}

#[test]
fn git_worktree_service_validates_pointers_status_submodules_and_prune_guards() {
    let env = WorktreeTestEnv::new("service");
    let platform = env.platform();
    let (repo, common_git) = env.create_main_repo("repos/app");
    let (wt_clean, reg_clean) = env.add_linked_worktree(
        &common_git,
        "feat-clean",
        "repos/app/.worktrees/feat-clean",
        "ref: refs/heads/feat/clean",
    );
    let (wt_locked, reg_locked) = env.add_linked_worktree(
        &common_git,
        "feat-locked",
        "repos/app/.worktrees/feat-locked",
        "ref: refs/heads/feat/locked",
    );
    fs::write(reg_locked.join("locked"), b"in use\n").unwrap();

    // Also create a valid submodule checkout
    let sub_checkout = repo.join("libs/sub");
    let sub_gitdir = common_git.join("modules/sub");
    fs::create_dir_all(&sub_checkout).unwrap();
    fs::create_dir_all(&sub_gitdir).unwrap();
    fs::write(
        sub_checkout.join(".git"),
        format!("gitdir: {}\n", env.canonical_norm(&sub_gitdir)),
    )
    .unwrap();
    fs::write(sub_gitdir.join("HEAD"), b"ref: refs/heads/main\n").unwrap();
    fs::write(
        sub_gitdir.join("config"),
        format!("[core]\n\tworktree = {}\n", env.canonical_norm(&sub_checkout)),
    )
    .unwrap();

    // Forged worktree with `dir/..` traversal must be rejected
    let forged = repo.join(".worktrees/forged");
    fs::create_dir_all(&forged).unwrap();
    fs::write(
        forged.join(".git"),
        b"gitdir: subdir/../../../.git/worktrees/feat-clean\n",
    )
    .unwrap();

    let mock_git = MockGitLauncher::new(true, true);
    let fake_git_exe = env.home.join("fake-git");
    fs::write(&fake_git_exe, b"").unwrap();
    let service = GitWorktreeService::new(
        Arc::clone(&platform),
        Some(mock_git.clone()),
        Some(fake_git_exe),
    );

    // 1. Main repo & submodule inspection
    assert!(service.inspect_main_repository(&repo).is_some());
    assert!(service.inspect_submodule(&sub_checkout).is_some());
    assert!(service.inspect_worktree(&forged, false, None).is_none());

    // 2. Enumerate registered worktrees finds both clean & locked
    let enumerated = service.enumerate_registered_worktrees(&common_git, &|| false);
    assert_eq!(enumerated.len(), 2);

    // 3. Inspect clean worktree with status check -> invokes read-only git env
    let info = service
        .inspect_worktree(&wt_clean, true, Some(&common_git))
        .expect("valid linked worktree");
    assert!(!info.is_locked);
    assert_eq!(info.has_uncommitted_changes, Some(true));
    assert_eq!(info.has_unmerged_commits, Some(true));
    assert_eq!(info.repository_name().as_deref(), Some("app"));

    let calls = mock_git.calls.lock().unwrap();
    assert!(!calls.is_empty());
    for (args, call_env) in calls.iter() {
        assert_eq!(call_env.get("GIT_OPTIONAL_LOCKS").map(String::as_str), Some("0"));
        assert_eq!(call_env.get("GIT_CONFIG_NOSYSTEM").map(String::as_str), Some("1"));
        assert!(args.iter().any(|a| a == "core.fsmonitor=false"));
    }
    drop(calls);

    // 4. Locked worktree is flagged locked & skips git status
    let locked_info = service
        .inspect_worktree(&wt_locked, true, Some(&common_git))
        .expect("locked worktree");
    assert!(locked_info.is_locked);
    assert_eq!(locked_info.has_uncommitted_changes, None);
    assert!(!service.registration_can_be_trashed(&locked_info));

    // 5. Prune refuses while checkout still exists; succeeds after checkout is removed
    assert!(!service.prune_worktree(&info));
    assert!(!service.registration_can_be_trashed(&info));
    fs::remove_dir_all(&wt_clean).unwrap();
    assert!(service.registration_can_be_trashed(&info));
    assert!(service.prune_worktree(&info));
    assert!(reg_clean.exists()); // mock launcher didn't delete it, just verified argv
}

#[test]
fn repo_worktree_scanner_discovers_client_generic_external_and_unifies_project_space() {
    let env = WorktreeTestEnv::new("scanner");
    let platform = env.platform();
    let safety = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());
    let sizer = DirectorySizer::new(Arc::clone(&platform));

    let (repo, common_git) = env.create_main_repo("code/alpha-repo");
    // 1. Client-owned Claude Code worktree inside repo
    let (_wt_claude, _) = env.add_linked_worktree(
        &common_git,
        "claude-wt",
        "code/alpha-repo/.claude/worktrees/claude-wt",
        "ref: refs/heads/claude/wt",
    );
    // 2. Generic `.worktrees/` inside repo
    let (wt_generic, reg_generic) = env.add_linked_worktree(
        &common_git,
        "generic-wt",
        "code/alpha-repo/.worktrees/generic-wt",
        "ref: refs/heads/feat/generic",
    );
    // 3. External worktree outside repo -> must be discovered as hard-protected externalReadOnly
    let (_wt_external, _) = env.add_linked_worktree(
        &common_git,
        "ext-wt",
        "code/alpha-ext-wt",
        "ref: refs/heads/feat/ext",
    );
    // 4. Locked worktree -> must be skipped
    let (_wt_locked, reg_locked) = env.add_linked_worktree(
        &common_git,
        "locked-wt",
        "code/alpha-repo/.worktrees/locked-wt",
        "ref: refs/heads/feat/locked",
    );
    fs::write(reg_locked.join("locked"), b"locked\n").unwrap();

    // Use mock git returning clean status so tests don't depend on host git config
    let mock_git = MockGitLauncher::new(false, false);
    let fake_git_exe = env.home.join("fake-git");
    fs::write(&fake_git_exe, b"").unwrap();
    let git_service = GitWorktreeService::new(
        Arc::clone(&platform),
        Some(mock_git),
        Some(fake_git_exe),
    );

    let hook = Arc::new(DefaultWorktreeScanHook::new(
        env.home.clone(),
        safety.clone(),
        sizer.clone(),
        git_service.clone(),
    ));
    let profiles = BuiltInClientRules::profiles_for(platform.as_ref(), Some(&safety));
    let code_root = RepoRoot::new(
        "Code",
        &PlatformPath::file_system_path(&env.home.join("code")),
        FileTimestamp::now(),
    );

    let scan_result = hook.scan_repo_worktrees(
        &profiles,
        &HashSet::new(),
        &HashSet::new(),
        std::slice::from_ref(&code_root),
        &[],
        &ExcludedItemMatcher::from_records(&[], Some(platform.paths_are_case_insensitive())),
        &|| false,
    );

    let claude_items = scan_result
        .items_by_client
        .get("claude-code")
        .expect("claude-code repo worktree should be discovered");
    assert_eq!(claude_items.len(), 1);
    assert_eq!(claude_items[0].safety_profile, RuleSafetyProfile::RepoWorktree);
    assert_eq!(claude_items[0].recommendation, CleanupRecommendation::ReviewSuggested);
    assert!(claude_items[0].hard_protection_reason.is_none());
    assert!(claude_items[0].worktree_registration_snapshot.is_some());

    let generic_items = scan_result
        .items_by_client
        .get("_generic-worktrees")
        .expect("generic and external worktrees should be discovered");
    assert_eq!(generic_items.len(), 2);
    let ext_item = generic_items
        .iter()
        .find(|i| i.file_name == "alpha-ext-wt")
        .expect("external worktree");
    assert!(ext_item.hard_protection_reason.is_some());
    assert_eq!(
        ext_item.hard_protection_message.as_ref().map(|m| m.key.as_str()),
        Some("core.workspace.externalReadOnly")
    );
    assert_eq!(scan_result.skipped_by_client.get("_generic-worktrees"), Some(&1));

    // Verify Git-backed ProjectSpaceIndex groups all worktrees under the same Git common dir!
    let mut all_items = claude_items.clone();
    all_items.extend(generic_items.clone());
    let index = hook.build_project_space_index(
        &all_items,
        std::slice::from_ref(&code_root),
        &profiles,
        platform.as_ref(),
        &|| false,
    );
    let expected_git_id = ProjectSpaceID::Git(env.canonical_norm(&common_git));
    let summaries = index.summaries(&all_items, Some(platform.as_ref()));
    assert!(
        summaries.iter().any(|s| s.id == expected_git_id && s.worktree_count == 3),
        "expected unified Git project space with 3 worktrees, got: {summaries:?}"
    );

    // Now test DefaultWorktreeCleanupHook + TrashCleaner:
    // A. Active index.lock blocks cleanup with safety.worktree.activeGitLock
    let generic_item = generic_items
        .iter()
        .find(|i| i.file_name == "generic-wt")
        .unwrap()
        .clone();
    let cleaner = TrashCleaner::new(
        safety.clone(),
        Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
    );
    let cleanup_hook = DefaultWorktreeCleanupHook::new(safety.clone(), git_service.clone());

    let lock_file = reg_generic.join("index.lock");
    fs::write(&lock_file, b"lock").unwrap();
    let blocked_res = cleaner.trash_with_options(
        std::slice::from_ref(&generic_item),
        TrashOptions {
            worktree_hook: Some(&cleanup_hook),
            ..TrashOptions::default()
        },
    );
    assert_eq!(blocked_res.trashed_items.len(), 0);
    assert_eq!(blocked_res.skipped_protected_items.len(), 1);
    assert_eq!(
        blocked_res.skipped_protected_items[0]
            .reason_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("safety.worktree.activeGitLock")
    );
    fs::remove_file(&lock_file).unwrap();

    // B. Creating & removing index.lock modified reg_generic's mtime, so the stale registration
    // snapshot must trigger a TOCTOU failure and ask for rescan!
    let stale_res = cleaner.trash_with_options(
        std::slice::from_ref(&generic_item),
        TrashOptions {
            worktree_hook: Some(&cleanup_hook),
            ..TrashOptions::default()
        },
    );
    assert_eq!(stale_res.trashed_items.len(), 0);
    assert_eq!(stale_res.failed_items.len(), 1);

    // C. Re-scan to capture fresh registration snapshot, then trash moves BOTH checkout and
    // `.git/worktrees/generic-wt` registration to trash while keeping the main repo intact!
    let fresh_scan = hook.scan_repo_worktrees(
        &profiles,
        &HashSet::new(),
        &HashSet::new(),
        std::slice::from_ref(&code_root),
        &[],
        &ExcludedItemMatcher::from_records(&[], Some(platform.paths_are_case_insensitive())),
        &|| false,
    );
    let fresh_generic = fresh_scan
        .items_by_client
        .get("_generic-worktrees")
        .unwrap()
        .iter()
        .find(|i| i.file_name == "generic-wt")
        .unwrap()
        .clone();
    let ok_res = cleaner.trash_with_options(
        std::slice::from_ref(&fresh_generic),
        TrashOptions {
            worktree_hook: Some(&cleanup_hook),
            ..TrashOptions::default()
        },
    );
    assert_eq!(ok_res.trashed_items.len(), 1);
    assert!(!wt_generic.exists(), "worktree checkout should be trashed");
    assert!(
        !reg_generic.exists(),
        "verified worktree registration directory should also be trashed"
    );
    assert!(repo.exists(), "main repository must remain untouched");
}

#[test]
fn scan_engine_default_hook_discovers_repo_worktrees_from_configured_repo_roots() {
    let env = WorktreeTestEnv::new("engine-default");
    let platform = env.platform();
    let (_, common_git) = env.create_main_repo("dev/service");
    let _ = env.add_linked_worktree(
        &common_git,
        "wt-one",
        "dev/service/.worktrees/wt-one",
        "ref: refs/heads/feat/one",
    );

    let engine = ScanEngine::new(Arc::clone(&platform), Some(env.home.clone()), None, None);
    let root = RepoRoot::new(
        "Dev",
        &PlatformPath::file_system_path(&env.home.join("dev")),
        FileTimestamp::now(),
    );
    let report = engine.scan_with_request(ScanRequest {
        repo_roots: &[root],
        ..ScanRequest::default()
    });
    let worktrees: Vec<_> = report
        .all_displayed_items()
        .into_iter()
        .filter(|i| i.worktree_subpath.is_some())
        .collect();
    assert_eq!(worktrees.len(), 1);
    assert_eq!(worktrees[0].file_name, "wt-one");
    assert_eq!(worktrees[0].client_id, "_generic-worktrees");

    // Verify PlatformKind helper parity for Windows UNC / macOS boundary rules
    let safety = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());
    let scanner = RepoWorktreeScanner::new(
        env.home.clone(),
        safety,
        DirectorySizer::new(Arc::clone(&platform)),
        GitWorktreeService::new(Arc::clone(&platform), None, None),
    );
    assert!(scanner.is_search_boundary(&scanner.normalize(&env.home)));
    if platform.platform() == PlatformKind::Macos {
        assert!(scanner.is_search_boundary(&format!(
            "{}/Documents/project",
            scanner.normalize(&env.home)
        )));
    }
}

#[test]
fn real_git_linked_worktrees_are_discovered_for_codex_and_cursor() {
    use std::process::Command;

    // Skip only in minimal environments without `git` on PATH.
    if Command::new("git").arg("--version").output().is_err() {
        return;
    }

    let env = WorktreeTestEnv::new("real-git");
    let platform = env.platform();

    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed: stdout={} stderr={}",
            args,
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    };

    // 1. Main repo + Cursor centralized linked worktree (`~/.cursor/worktrees/task-wt`)
    let main_repo = env.home.join("code").join("app");
    fs::create_dir_all(&main_repo).unwrap();
    let main_repo_str = main_repo.to_string_lossy().into_owned();
    run_git(&["init", "--quiet", "--template=", &main_repo_str]);
    run_git(&[
        "-C",
        &main_repo_str,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "init",
    ]);

    let cursor_wt = env.home.join(".cursor").join("worktrees").join("task-wt");
    fs::create_dir_all(cursor_wt.parent().unwrap()).unwrap();
    let cursor_wt_str = cursor_wt.to_string_lossy().into_owned();
    run_git(&[
        "-C",
        &main_repo_str,
        "worktree",
        "add",
        "--quiet",
        "--detach",
        &cursor_wt_str,
        "HEAD",
    ]);
    fs::write(cursor_wt.join("notes.txt"), b"worktree-file-content").unwrap();

    // 2. Bare origin + Codex date-bucket linked worktree (`~/.codex/worktrees/2026-01-15/slug`)
    let bare_origin = env.home.join("worktree-origin.git");
    let bare_origin_str = bare_origin.to_string_lossy().into_owned();
    run_git(&["clone", "--quiet", "--bare", &main_repo_str, &bare_origin_str]);

    let codex_wt = env
        .home
        .join(".codex")
        .join("worktrees")
        .join("2026-01-15")
        .join("real-git-slug");
    fs::create_dir_all(codex_wt.parent().unwrap()).unwrap();
    let codex_wt_str = codex_wt.to_string_lossy().into_owned();
    run_git(&[
        "--git-dir",
        &bare_origin_str,
        "worktree",
        "add",
        "--quiet",
        "--detach",
        &codex_wt_str,
        "HEAD",
    ]);
    fs::write(codex_wt.join("scratch.txt"), b"uncommitted work").unwrap();

    // 3. Codex session pointing at `main_repo` so we verify Project Space merges Codex + Cursor
    // even when Git writes expanded long paths (`runneradmin`) while `home` uses Windows 8.3 short paths (`RUNNER~1`).
    let codex_session_dir = env
        .home
        .join(".codex")
        .join("sessions")
        .join("2026")
        .join("02");
    fs::create_dir_all(&codex_session_dir).unwrap();
    let codex_session_id = generate_uuid_v4();
    let codex_session_file =
        codex_session_dir.join(format!("rollout-2026-02-01T10-00-00-{codex_session_id}.jsonl"));
    let meta_json = serde_json::json!({
        "type": "session_meta",
        "payload": { "id": codex_session_id, "cwd": main_repo_str }
    });
    let msg_json = serde_json::json!({
        "type": "event_msg",
        "payload": { "type": "user_message", "message": "Codex root session" }
    });
    fs::write(
        &codex_session_file,
        format!("{meta_json}\n{msg_json}\n"),
    )
    .unwrap();

    // Verify each layer directly so any platform-specific mismatch reports exact diagnostics.
    let git_svc = GitWorktreeService::new(Arc::clone(&platform), None, None);
    let guard = SafetyGuard::new(Arc::clone(&platform), Some(env.home.clone()), HashSet::new());
    let sizer = DirectorySizer::new(Arc::clone(&platform));

    for (label, wt_path) in [("cursor", &cursor_wt), ("codex", &codex_wt)] {
        let dot_git_raw = fs::read_to_string(wt_path.join(".git")).unwrap_or_default();
        let dot_git_id = platform.identity(&wt_path.join(".git"));
        let target_decision =
            guard.validate_target_with_profile(wt_path, RuleSafetyProfile::EphemeralWorkspace);
        assert!(
            target_decision.is_allowed(),
            "{label} validate_target_with_profile blocked: {target_decision:?} (home={:?}, wt={:?}, .git={dot_git_raw:?})",
            env.home,
            wt_path
        );
        let inspected = git_svc.inspect_worktree(wt_path, true, None);
        if inspected.is_none() {
            let parsed_git_dir = dot_git_raw
                .trim_matches(['\r', '\n'])
                .strip_prefix("gitdir: ")
                .unwrap_or("");
            let reg_gitdir = fs::read_to_string(Path::new(parsed_git_dir).join("gitdir"));
            let reg_commondir = fs::read_to_string(Path::new(parsed_git_dir).join("commondir"));
            panic!(
                "{label} inspect_worktree returned None! home={:?}, wt={:?}, .git={dot_git_raw:?}, .git_id={dot_git_id:?}, reg_gitdir={reg_gitdir:?}, reg_commondir={reg_commondir:?}",
                env.home,
                wt_path
            );
        }
        let sized = sizer.inspect(
            wt_path,
            aicleaner_core::scan::InspectOptions {
                safety_guard: Some(&guard),
                safety_profile: RuleSafetyProfile::EphemeralWorkspace,
                capture_snapshot: true,
                ..Default::default()
            },
        );
        assert!(
            sized
                .as_ref()
                .is_some_and(|s| s.protected_descendant_reason.is_none() && s.size_bytes > 0),
            "{label} sizer.inspect failed or blocked: {sized:?} (.git_id={dot_git_id:?})"
        );
    }

    let engine = ScanEngine::new(Arc::clone(&platform), Some(env.home.clone()), None, None);
    let report = engine.scan();
    let displayed = report.all_displayed_items();
    let cursor_item = displayed
        .iter()
        .find(|i| i.client_id == "cursor" && i.file_name == "task-wt")
        .unwrap_or_else(|| {
            panic!(
                "expected cursor worktree item in scan report, got: {:?}",
                displayed
                    .iter()
                    .map(|i| (&i.client_id, &i.rule_id, &i.file_name))
                    .collect::<Vec<_>>()
            )
        });
    assert!(
        displayed
            .iter()
            .any(|i| i.client_id == "codex" && i.file_name == "real-git-slug"),
        "expected codex worktree item in scan report, got: {:?}",
        displayed
            .iter()
            .map(|i| (&i.client_id, &i.rule_id, &i.file_name))
            .collect::<Vec<_>>()
    );
    assert!(
        !displayed
            .iter()
            .any(|i| i.client_id == "_generic-worktrees" && i.file_name == "task-wt"),
        "cursor worktree must not be duplicated under _generic-worktrees"
    );
    let codex_session_item = displayed
        .iter()
        .find(|i| i.client_id == "codex" && i.file_name.ends_with(".jsonl"))
        .expect("expected codex session item at main_repo");
    let expected_git_id =
        ProjectSpaceID::Git(format!("{}/.git", env.canonical_norm(&main_repo)));
    let codex_project = report
        .project_space_index
        .project_for_item_id(&codex_session_item.id)
        .cloned();
    let cursor_project = report
        .project_space_index
        .project_for_item_id(&cursor_item.id)
        .cloned();
    assert_eq!(codex_project, Some(expected_git_id.clone()));
    assert_eq!(
        cursor_project,
        Some(expected_git_id),
        "Cursor worktree must merge into the same ProjectSpaceID::Git as Codex session (codex={codex_project:?}, cursor={cursor_project:?})"
    );
}
