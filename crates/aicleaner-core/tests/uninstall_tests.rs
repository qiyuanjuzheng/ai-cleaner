use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aicleaner_core::platform::{
    FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::process::{ProcessLaunching, ProcessRunResult};
use aicleaner_core::rules::BuiltInClientRules;
use aicleaner_core::safety::{PlatformTrashPerformer, SafetyGuard};
use aicleaner_core::storage::ProjectProtectionStore;
use aicleaner_core::uninstall::{
    BrewPackageKind, ClientInstallSpec, InstallAppSpec, InstallDataRootSpec, InstallPackageSpec,
    InstallResidueSpec, PackageInstallState, PackageManagerKind, PackageManagerRunner,
    PackageUninstallStep, RunningProcessListing, RunningProcessMatcher, SystemRunningProcessLister,
    UninstallBlocker, UninstallEntryKind, UninstallExecutor, UninstallPlanner, UninstallTier,
};
use aicleaner_core::utilities::generate_uuid_v4;

struct UninstallTestEnv {
    root: PathBuf,
    home: PathBuf,
    trash: PathBuf,
}

impl UninstallTestEnv {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "aicleaner-uninstall-{tag}-{}",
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

    fn write_file(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let p = self.home.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&p, bytes).unwrap();
        p
    }
}

impl Drop for UninstallTestEnv {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct StubProcessLister {
    executables: Mutex<Vec<String>>,
}

impl StubProcessLister {
    fn new(list: Vec<String>) -> Arc<Self> {
        Arc::new(Self {
            executables: Mutex::new(list),
        })
    }

    fn set(&self, list: Vec<String>) {
        *self.executables.lock().unwrap() = list;
    }
}

impl RunningProcessListing for StubProcessLister {
    fn running_executables(&self) -> Vec<String> {
        self.executables.lock().unwrap().clone()
    }
}

struct MockPkgLauncher {
    calls: Mutex<Vec<Vec<String>>>,
    responses: Mutex<HashMap<String, ProcessRunResult>>,
}

impl MockPkgLauncher {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            responses: Mutex::new(HashMap::new()),
        })
    }

    fn set_response(&self, key: &str, res: ProcessRunResult) {
        self.responses
            .lock()
            .unwrap()
            .insert(key.to_string(), res);
    }
}

impl ProcessLaunching for MockPkgLauncher {
    fn run(
        &self,
        _executable: &Path,
        arguments: &[String],
        _environment: &BTreeMap<String, String>,
        _timeout: Duration,
        _output_limit: usize,
    ) -> Option<ProcessRunResult> {
        self.calls.lock().unwrap().push(arguments.to_vec());
        let joined = arguments.join(" ");
        let map = self.responses.lock().unwrap();
        for (k, v) in map.iter() {
            if joined.contains(k) {
                return Some(v.clone());
            }
        }
        Some(ProcessRunResult {
            exit_code: 0,
            standard_output: String::new(),
            standard_error: String::new(),
            timed_out: false,
        })
    }
}

#[test]
fn running_process_matcher_handles_bundles_exclusions_cli_guard_and_proc_parsing() {
    let executables = vec![
        "/Applications/Cursor.app/Contents/MacOS/Cursor".to_string(),
        "/Applications/Other.app/Contents/MacOS/claude".to_string(),
        "/usr/local/bin/codex".to_string(),
        r"C:\Program Files\Claude\Claude.exe".to_string(),
    ];

    // App bundle prefix match
    assert_eq!(
        RunningProcessMatcher::first_match(
            &executables,
            &[PathBuf::from("/Applications/Cursor.app")],
            &["cursor".to_string()],
            true,
            &[],
        ),
        Some("/Applications/Cursor.app/Contents/MacOS/Cursor".to_string())
    );

    // Excluded app prefix prevents false positive
    assert_eq!(
        RunningProcessMatcher::first_match(
            &executables,
            &[],
            &["cursor".to_string()],
            true,
            &[PathBuf::from("/Applications/Cursor.app")],
        ),
        None
    );

    // Pure CLI client (`app_paths` empty) ignores GUI `.app/Contents/` processes
    assert_eq!(
        RunningProcessMatcher::first_match(&executables, &[], &["claude".to_string()], false, &[]),
        None
    );

    // Pure CLI client matches standalone binary & Windows `.exe`
    assert_eq!(
        RunningProcessMatcher::first_match(&executables, &[], &["codex".to_string()], false, &[]),
        Some("/usr/local/bin/codex".to_string())
    );
    assert_eq!(
        RunningProcessMatcher::first_match(&executables, &[], &["claude".to_string()], true, &[]),
        Some(r"C:\Program Files\Claude\Claude.exe".to_string())
    );

    // Command-line token extraction
    let tokens = SystemRunningProcessLister::extract_executable_tokens(&[
        "  /usr/bin/codex --flag ".to_string(),
        "".to_string(),
        "claude".to_string(),
    ]);
    assert_eq!(tokens, vec!["/usr/bin/codex", "claude"]);
}

#[test]
fn package_manager_runner_parses_all_managers_and_rejects_tampered_steps() {
    let env = UninstallTestEnv::new("pkg-runner");
    let platform = env.platform();

    // 1. Output parsers for all 7 package managers
    let npm_spec = InstallPackageSpec {
        id: "npm-claude".into(),
        display_name: "Claude CLI (npm)".into(),
        manager: PackageManagerKind::Npm,
        name: "@anthropic-ai/claude-code".into(),
        brew_kind: None,
        process_names: vec!["claude".into()],
    };
    assert!(PackageManagerRunner::output_mentions(
        r#"{"dependencies":{"@anthropic-ai/claude-code":{"version":"1.0.0"}}}"#,
        &npm_spec
    ));
    assert!(!PackageManagerRunner::output_mentions(
        r#"{"dependencies":{"other":{"version":"1.0.0"}}}"#,
        &npm_spec
    ));

    let pnpm_spec = InstallPackageSpec {
        manager: PackageManagerKind::Pnpm,
        ..npm_spec.clone()
    };
    assert!(PackageManagerRunner::output_mentions(
        r#"[{"dependencies":{"@anthropic-ai/claude-code":{"version":"1.0.0"}}}]"#,
        &pnpm_spec
    ));

    let yarn_spec = InstallPackageSpec {
        manager: PackageManagerKind::Yarn,
        ..npm_spec.clone()
    };
    assert!(PackageManagerRunner::output_mentions(
        "info \"@anthropic-ai/claude-code@1.2.3\" has binaries:\n",
        &yarn_spec
    ));

    let bun_spec = InstallPackageSpec {
        manager: PackageManagerKind::Bun,
        ..npm_spec.clone()
    };
    assert!(PackageManagerRunner::output_mentions(
        "├── @anthropic-ai/claude-code@1.2.3\n",
        &bun_spec
    ));

    let brew_spec = InstallPackageSpec {
        id: "brew-codex".into(),
        display_name: "Codex (Homebrew)".into(),
        manager: PackageManagerKind::Brew,
        name: "codex".into(),
        brew_kind: Some(BrewPackageKind::Cask),
        process_names: vec!["codex".into()],
    };
    assert!(PackageManagerRunner::output_mentions("codex 0.1.0\n", &brew_spec));
    assert!(!PackageManagerRunner::output_mentions("   \n", &brew_spec));
    assert_eq!(
        PackageManagerRunner::uninstall_arguments(&brew_spec),
        vec!["uninstall", "--cask", "codex"]
    );

    let uv_spec = InstallPackageSpec {
        id: "uv-aider".into(),
        display_name: "Aider (uv)".into(),
        manager: PackageManagerKind::Uv,
        name: "aider-chat".into(),
        brew_kind: None,
        process_names: vec!["aider".into()],
    };
    assert!(PackageManagerRunner::output_mentions(
        "aider-chat v0.80.0\n- aider\n",
        &uv_spec
    ));

    // 2. End-to-end detect + uninstall + tampered command rejection
    let bin_dir = env.home.join("fake-bin");
    fs::create_dir_all(&bin_dir).unwrap();
    let npm_name = if platform.platform() == PlatformKind::Windows {
        "npm.exe"
    } else {
        "npm"
    };
    let fake_npm = bin_dir.join(npm_name);
    fs::write(&fake_npm, b"fake").unwrap();

    let mock_launcher = MockPkgLauncher::new();
    mock_launcher.set_response(
        "ls -g",
        ProcessRunResult {
            exit_code: 0,
            standard_output: r#"{"dependencies":{"@anthropic-ai/claude-code":{"version":"1.0.0"}}}"#
                .to_string(),
            standard_error: String::new(),
            timed_out: false,
        },
    );
    mock_launcher.set_response(
        "uninstall -g",
        ProcessRunResult {
            exit_code: 0,
            standard_output: "removed 1 package\n".to_string(),
            standard_error: String::new(),
            timed_out: false,
        },
    );

    let runner = PackageManagerRunner::new(
        Arc::clone(&platform),
        Some(mock_launcher),
        Some(vec![bin_dir]),
    );
    let (state, step) = runner.detect(&npm_spec);
    assert_eq!(state, PackageInstallState::Installed);
    let step = step.expect("detected uninstall step");
    assert_eq!(step.command_line(), "npm uninstall -g @anthropic-ai/claude-code");

    let ok_outcome = runner.uninstall(&step);
    assert!(ok_outcome.success);
    assert_eq!(
        ok_outcome.message_detail.as_ref().map(|m| m.key.as_str()),
        Some("core.pkg.uninstalled")
    );

    // Tampered arguments must be rejected without launching
    let tampered = PackageUninstallStep {
        arguments: vec!["exec".into(), "rm".into(), "-rf".into(), "/".into()],
        ..step
    };
    let rejected = runner.uninstall(&tampered);
    assert!(!rejected.success);
    assert_eq!(
        rejected.message_detail.as_ref().map(|m| m.key.as_str()),
        Some("core.pkg.commandRejected")
    );
}

#[test]
fn uninstall_planner_and_executor_enforce_tiers_running_blockers_protection_and_toctou() {
    let env = UninstallTestEnv::new("plan-exec");
    let platform = env.platform();
    let safety = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());

    let app_path = env.write_file("Apps/DemoAI.app/Contents/MacOS/DemoAI", b"binary");
    let app_bundle = env.home.join("Apps/DemoAI.app");
    let residue_file = env.write_file("Library/Caches/DemoAI/cache.bin", &[b'c'; 512]);
    let data_file = env.write_file(".demo-ai/sessions/s1.jsonl", b"{}\n");
    let cred_file = env.write_file(".demo-ai/auth.json", b"{\"token\":\"x\"}");
    let _ = (app_path, residue_file, data_file, cred_file);

    let profile = BuiltInClientRules::profiles_for(platform.as_ref(), Some(&safety))
        .into_iter()
        .find(|p| p.id == "cursor")
        .unwrap();
    let mut demo_profile = profile;
    demo_profile.id = "demo-ai".to_string();
    demo_profile.name = "Demo AI".to_string();
    demo_profile.rules.clear();

    let spec = ClientInstallSpec {
        profile_id: "demo-ai".to_string(),
        apps: vec![InstallAppSpec {
            id: "demo-app".into(),
            display_name: "Demo AI App".into(),
            paths: vec![app_bundle.clone()],
            bundle_id: None,
            process_names: vec!["DemoAI".into()],
        }],
        packages: Vec::new(),
        binaries: Vec::new(),
        residues: vec![InstallResidueSpec {
            id: "demo-cache".into(),
            display_name: "Demo Cache".into(),
            path: env.home.join("Library/Caches/DemoAI"),
        }],
        data_roots: vec![
            InstallDataRootSpec {
                id: "demo-sessions".into(),
                display_name: "Demo Sessions".into(),
                path: env.home.join(".demo-ai/sessions"),
                tier: UninstallTier::UserData,
            },
            InstallDataRootSpec {
                id: "demo-root".into(),
                display_name: "Demo Root".into(),
                path: env.home.join(".demo-ai"),
                tier: UninstallTier::Credentials,
            },
        ],
    };

    let mut specs = HashMap::new();
    specs.insert("demo-ai".to_string(), spec);

    let lister = StubProcessLister::new(vec![PlatformPath::file_system_path(
        &app_bundle.join("Contents/MacOS/DemoAI"),
    )]);
    let protection_store =
        ProjectProtectionStore::new(env.home.join(".aicleaner-data/protected-projects.json"));

    let planner = UninstallPlanner::new(
        Arc::clone(&platform),
        Some(safety.clone()),
        Some(vec![demo_profile]),
        Some(specs),
        None,
        Some(lister.clone()),
        Some(protection_store.clone()),
    );

    // 1. Install status reports installed=true, running=true
    let statuses = planner.install_statuses();
    assert_eq!(statuses["demo-ai"].installed, true);
    assert_eq!(statuses["demo-ai"].running, true);

    // 2. Plan while running is blocked
    let blocked_plan = planner.plan("demo-ai", false, false, &|| false).unwrap();
    assert!(!blocked_plan.is_executable());
    assert!(blocked_plan
        .blockers
        .iter()
        .any(|b| matches!(b, UninstallBlocker::Running { .. })));

    // 3. Stop process -> default plan includes ONLY app + residual (not userData/credentials)
    lister.set(Vec::new());
    let default_plan = planner.plan("demo-ai", false, false, &|| false).unwrap();
    assert!(default_plan.is_executable());
    assert_eq!(default_plan.entries.len(), 2);
    assert!(default_plan
        .entries
        .iter()
        .all(|e| matches!(e.tier, UninstallTier::App | UninstallTier::Residual)));

    // 4. With protected project set, `includeCredentials=true` skips userData/credentials entries
    let mut protected = BTreeSet::new();
    protected.insert(PlatformPath::normalize_path(&env.home.join("workspace/keep")));
    protection_store.save(&protected).unwrap();

    let protected_plan = planner.plan("demo-ai", false, true, &|| false).unwrap();
    assert!(!protected_plan.skipped.is_empty());
    assert!(protected_plan
        .warning_messages
        .iter()
        .any(|m| m.key == "core.uninstall.warn.protectedProjectsSkipped"));

    // Clear protection -> credentials plan deduplicates `.demo-ai/sessions` under `.demo-ai`!
    protection_store.save(&BTreeSet::new()).unwrap();
    let full_plan = planner.plan("demo-ai", false, true, &|| false).unwrap();
    assert!(full_plan.is_executable());
    assert!(full_plan.include_user_data);
    assert!(full_plan.include_credentials);
    // `.demo-ai` subsumes `.demo-ai/sessions`
    assert_eq!(full_plan.entries.len(), 3);
    assert!(full_plan
        .entries
        .iter()
        .any(|e| e.kind == UninstallEntryKind::AppBundle));

    // 5. Executor re-checks running process before trashing
    lister.set(vec!["DemoAI".to_string()]);
    let executor = UninstallExecutor::new(
        Arc::clone(&platform),
        Some(safety.clone()),
        None,
        Some(lister.clone()),
        Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
        Some(protection_store),
    );
    let blocked_exec = executor.execute(&default_plan, &|| false);
    assert_eq!(blocked_exec.trashed.len(), 0);
    assert_eq!(blocked_exec.skipped.len(), 2);

    // 6. TOCTOU replacement check: replace cache directory with a file after preview!
    lister.set(Vec::new());
    let cache_dir = env.home.join("Library/Caches/DemoAI");
    fs::remove_dir_all(&cache_dir).unwrap();
    fs::write(&cache_dir, b"replaced").unwrap();

    let exec_res = executor.execute(&default_plan, &|| false);
    assert_eq!(exec_res.trashed.len(), 1); // app bundle trashed
    assert_eq!(exec_res.failed.len(), 1); // replaced cache rejected
    assert_eq!(
        exec_res.failed[0]
            .reason_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("core.uninstall.replacedAfterPreview")
    );
    assert!(!app_bundle.exists());
    assert!(cache_dir.exists());
    assert_eq!(exec_res.as_cleanup_result().trashed_items.len(), 1);
    let _ = FileTimestamp::now();
}
