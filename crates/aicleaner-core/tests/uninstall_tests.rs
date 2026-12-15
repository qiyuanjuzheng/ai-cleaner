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
#[cfg(target_os = "windows")]
use aicleaner_core::uninstall::{
    is_valid_windows_uninstaller_step, WindowsUninstallRegistryEntry,
    WindowsUninstallRegistryListing, WindowsUninstallerOutcome, WindowsUninstallerRunning,
    WindowsUninstallerStep,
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

    fn platform_for(&self, kind: PlatformKind) -> Arc<dyn PlatformAdapter> {
        let mut sb = SandboxPlatformAdapter::new(self.home.clone()).with_platform(kind);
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

#[test]
fn windows_winget_and_scoop_package_validation_and_matching() {
    use aicleaner_core::uninstall::install_catalog::is_valid_package_name_for_manager;

    assert!(is_valid_package_name_for_manager(
        PackageManagerKind::Winget,
        "Anysphere.Cursor"
    ));
    assert!(is_valid_package_name_for_manager(
        PackageManagerKind::Winget,
        "ByteDance.Trae"
    ));
    assert!(!is_valid_package_name_for_manager(
        PackageManagerKind::Winget,
        "cursor"
    ));
    assert!(!is_valid_package_name_for_manager(
        PackageManagerKind::Winget,
        "Foo..Bar"
    ));
    assert!(is_valid_package_name_for_manager(
        PackageManagerKind::Scoop,
        "opencode"
    ));
    assert!(!is_valid_package_name_for_manager(
        PackageManagerKind::Scoop,
        "@scope/pkg"
    ));

    let winget_spec = InstallPackageSpec {
        id: "win-cursor-winget".to_string(),
        display_name: "Cursor (WinGet)".to_string(),
        manager: PackageManagerKind::Winget,
        name: "Anysphere.Cursor".to_string(),
        brew_kind: None,
        process_names: vec!["Cursor.exe".to_string()],
    };
    assert_eq!(
        PackageManagerRunner::detect_arguments(&winget_spec),
        vec![
            "list",
            "--exact",
            "--id",
            "Anysphere.Cursor",
            "--accept-source-agreements",
            "--disable-interactivity"
        ]
    );
    assert!(PackageManagerRunner::output_mentions(
        "Name   Id               Version\nCursor Anysphere.Cursor 1.2.3\n",
        &winget_spec
    ));
    assert!(!PackageManagerRunner::output_mentions(
        "No installed package found matching input criteria.\n",
        &winget_spec
    ));

    let scoop_spec = InstallPackageSpec {
        id: "win-opencode-scoop".to_string(),
        display_name: "OpenCode (Scoop)".to_string(),
        manager: PackageManagerKind::Scoop,
        name: "opencode".to_string(),
        brew_kind: None,
        process_names: vec!["opencode".to_string()],
    };
    assert!(PackageManagerRunner::output_mentions(
        "Name     Version Source\n----     ------- ------\nopencode 1.19.6  main\n",
        &scoop_spec
    ));
    let scoop_step = PackageUninstallStep {
        manager: PackageManagerKind::Scoop,
        name: "opencode".to_string(),
        brew_kind: None,
        executable: PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
        arguments: vec![
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-File".into(),
            r"C:\Users\dev\scoop\shims\scoop.ps1".into(),
            "uninstall".into(),
            "opencode".into(),
        ],
    };
    assert_eq!(scoop_step.command_line(), "scoop uninstall opencode");

    // RunningProcessMatcher strips `.exe` from both executables and manifest processNames
    assert!(RunningProcessMatcher::first_match(
        &[r"C:\Users\dev\AppData\Local\Programs\cursor\Cursor.exe".to_string()],
        &[],
        &["Cursor.exe".to_string()],
        true,
        &[],
    )
    .is_some());
}

#[cfg(target_os = "windows")]
struct StubWindowsRegistry {
    entries: Vec<WindowsUninstallRegistryEntry>,
}

#[cfg(target_os = "windows")]
impl WindowsUninstallRegistryListing for StubWindowsRegistry {
    fn list_entries(&self) -> Vec<WindowsUninstallRegistryEntry> {
        self.entries.clone()
    }
}

#[test]
fn safety_guard_blocks_windows_system_and_container_uninstall_roots() {
    let env = UninstallTestEnv::new("win-safety-roots");
    let platform = env.platform_for(PlatformKind::Windows);
    let guard = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());

    for forbidden in [
        "C:/",
        "D:/",
        "C:/Windows",
        "C:/Windows/System32",
        "C:/Program Files",
        "D:/Program Files (x86)",
        "C:/ProgramData",
        "C:/Users",
        "C:/Program Files/WindowsApps/Anthropic.Claude",
        "C:/Program Files/Common Files/System",
        "C:/Program Files/Windows Defender",
    ] {
        let decision = guard.validate_uninstall_target(Path::new(forbidden));
        assert!(
            !decision.is_allowed(),
            "expected SafetyGuard to block Windows container/system path {forbidden}"
        );
    }

    // %LOCALAPPDATA%/Programs container itself must be blocked
    let local_programs = env.home.join("AppData/Local/Programs");
    assert!(
        !guard.validate_uninstall_target(&local_programs).is_allowed(),
        "expected SafetyGuard to block ~/AppData/Local/Programs container"
    );

    // Individual app subdirectory inside D:/Program Files (x86)/WorkBuddy:
    // blocked for regular cleanup, allowed for whitelist uninstall.
    let custom_app_dir = Path::new("D:/Program Files (x86)/WorkBuddy");
    assert!(
        !guard.validate_target(custom_app_dir).is_allowed(),
        "regular cleanup must continue to block D:/Program Files (x86)/..."
    );
    assert!(
        guard.validate_uninstall_target(custom_app_dir).is_allowed(),
        "expected individual app directory under D:/Program Files (x86)/ to be allowed for uninstall"
    );
}

#[cfg(target_os = "windows")]
#[test]
fn windows_registry_discovers_custom_drive_apps_and_rejects_unsafe_entries() {
    let env = UninstallTestEnv::new("win-reg-discover");
    let platform = env.platform();

    // Create custom install directories outside %LOCALAPPDATA%\Programs (inside sandbox home so Windows other-user policy allows them)
    let workbuddy_dir = env.home.join("CustomApps/WorkBuddy");
    fs::create_dir_all(&workbuddy_dir).unwrap();
    fs::write(workbuddy_dir.join("WorkBuddy.exe"), b"MZ").unwrap();

    let zcode_dir = env.home.join("CustomApps/ZCode");
    fs::create_dir_all(&zcode_dir).unwrap();
    fs::write(zcode_dir.join("ZCode.exe"), b"MZ").unwrap();

    // Squirrel-style layout for Claude Desktop
    let claude_dir = env.home.join("CustomApps/AnthropicClaude");
    fs::create_dir_all(claude_dir.join("app-1.0.0")).unwrap();
    fs::write(claude_dir.join("Update.exe"), b"MZ").unwrap();
    fs::write(claude_dir.join("app-1.0.0/claude.exe"), b"MZ").unwrap();

    // Bogus directory without the whitelisted executable
    let decoy_dir = env.home.join("CustomApps/CursorDecoy");
    fs::create_dir_all(&decoy_dir).unwrap();
    fs::write(decoy_dir.join("NotCursor.exe"), b"MZ").unwrap();

    // Personal Documents directory (must be rejected even if exe exists)
    let docs_dir = env.home.join("Documents/FakeWorkBuddy");
    fs::create_dir_all(&docs_dir).unwrap();
    fs::write(docs_dir.join("WorkBuddy.exe"), b"MZ").unwrap();

    let registry = Arc::new(StubWindowsRegistry {
        entries: vec![
            // Empty InstallLocation; discovered via DisplayIcon with `,0` suffix
            WindowsUninstallRegistryEntry {
                display_name: "WorkBuddy 5.12.2".into(),
                install_location: String::new(),
                display_icon: format!("{},0", workbuddy_dir.join("WorkBuddy.exe").display()),
                uninstall_string: format!(
                    "\"{}\" /currentuser",
                    workbuddy_dir.join("Uninstall WorkBuddy.exe").display()
                ),
            },
            // Empty InstallLocation & .ico icon; discovered via quoted UninstallString
            WindowsUninstallRegistryEntry {
                display_name: "ZCode 3.16.3".into(),
                install_location: String::new(),
                display_icon: format!("{}", zcode_dir.join("uninstallerIcon.ico").display()),
                uninstall_string: format!(
                    "\"{}\" /currentuser",
                    zcode_dir.join("Uninstall ZCode.exe").display()
                ),
            },
            // Squirrel layout via InstallLocation
            WindowsUninstallRegistryEntry {
                display_name: "Claude".into(),
                install_location: format!("{}", claude_dir.display()),
                display_icon: String::new(),
                uninstall_string: String::new(),
            },
            // Decoy without matching exe -> must NOT match cursor
            WindowsUninstallRegistryEntry {
                display_name: "Cursor".into(),
                install_location: format!("{}", decoy_dir.display()),
                display_icon: String::new(),
                uninstall_string: String::new(),
            },
            // Unsafe Documents path -> must be rejected
            WindowsUninstallRegistryEntry {
                display_name: "WorkBuddy Evil".into(),
                install_location: format!("{}", docs_dir.display()),
                display_icon: String::new(),
                uninstall_string: String::new(),
            },
            // System helper UninstallString -> must be ignored
            WindowsUninstallRegistryEntry {
                display_name: "Cursor MSI".into(),
                install_location: String::new(),
                display_icon: String::new(),
                uninstall_string: r"C:\Windows\System32\msiexec.exe /X{1234}".into(),
            },
        ],
    });

    let profiles = BuiltInClientRules::profiles_for(platform.as_ref(), None);
    let lister = StubProcessLister::new(vec![]);
    let planner = UninstallPlanner::new(
        Arc::clone(&platform),
        None,
        Some(profiles),
        None,
        None,
        Some(lister.clone()),
        None,
    )
    .with_windows_registry(registry);

    let statuses = planner.install_statuses();
    assert!(
        statuses.get("workbuddy").is_some_and(|s| s.installed),
        "WorkBuddy in custom drive should be detected as installed"
    );
    assert!(
        statuses.get("zcode").is_some_and(|s| s.installed),
        "ZCode via UninstallString should be detected as installed"
    );
    assert!(
        statuses.get("claude-desktop").is_some_and(|s| s.installed),
        "Claude Desktop Squirrel layout should be detected as installed"
    );
    assert!(
        statuses.get("cursor").is_some_and(|s| !s.installed),
        "Decoy without Cursor.exe must NOT mark cursor as installed"
    );

    // Planning WorkBuddy should include the custom drive directory, never Documents
    let plan = planner
        .plan("workbuddy", false, false, &|| false)
        .expect("workbuddy plan");
    let app_paths: Vec<String> = plan
        .entries
        .iter()
        .filter(|e| e.kind == UninstallEntryKind::AppBundle)
        .filter_map(|e| e.path.as_deref().map(PlatformPath::normalize_path))
        .collect();
    let expected_wb = PlatformPath::normalize_path(&workbuddy_dir);
    assert_eq!(app_paths, vec![expected_wb.clone()]);

    // Running check must block uninstall when custom-drive WorkBuddy.exe is running
    lister.set(vec![workbuddy_dir
        .join("WorkBuddy.exe")
        .to_string_lossy()
        .into_owned()]);
    let running_plan = planner
        .plan("workbuddy", false, false, &|| false)
        .expect("running workbuddy plan");
    assert!(
        running_plan
            .blockers
            .iter()
            .any(|b| matches!(b, UninstallBlocker::Running { .. })),
        "custom-drive running WorkBuddy.exe must block uninstall"
    );
}

#[cfg(target_os = "windows")]
#[test]
fn windows_native_uninstaller_runs_wizard_and_skips_residue_when_cancelled() {
    struct StubNativeRunner {
        succeed: bool,
        calls: Mutex<Vec<String>>,
    }

    impl WindowsUninstallerRunning for StubNativeRunner {
        fn run(
            &self,
            step: &WindowsUninstallerStep,
            _platform: &dyn PlatformAdapter,
            _is_cancelled: &dyn Fn() -> bool,
        ) -> WindowsUninstallerOutcome {
            self.calls.lock().unwrap().push(step.command_line());
            if self.succeed {
                WindowsUninstallerOutcome {
                    success: true,
                    message: "官方卸载向导已完成".into(),
                    message_detail: None,
                }
            } else {
                WindowsUninstallerOutcome {
                    success: false,
                    message: "官方卸载向导已取消".into(),
                    message_detail: None,
                }
            }
        }
    }

    let env = UninstallTestEnv::new("win-native-wizard");
    let platform = env.platform();

    let app_dir = env.home.join("CustomApps/WorkBuddy");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("WorkBuddy.exe"), b"MZ-app-binary").unwrap();
    let uninstaller_exe = app_dir.join("Uninstall WorkBuddy.exe");
    fs::write(&uninstaller_exe, b"MZ-uninstaller").unwrap();

    // Also create a real updater residue folder under %LOCALAPPDATA%
    let residue_dir = env.home.join("AppData/Local/@genieworkbuddy-desktop-updater");
    fs::create_dir_all(&residue_dir).unwrap();
    fs::write(residue_dir.join("pending.bin"), b"updater-payload").unwrap();

    // Security check on WindowsUninstallerStep
    let bad_arg_step = WindowsUninstallerStep {
        executable: uninstaller_exe.clone(),
        arguments: vec!["/currentuser & calc.exe".into()],
        install_dir: app_dir.clone(),
        verify_executables: vec!["WorkBuddy.exe".into()],
    };
    assert!(
        !is_valid_windows_uninstaller_step(&bad_arg_step, platform.as_ref()),
        "arguments with shell metacharacters must be rejected"
    );
    let outside_step = WindowsUninstallerStep {
        executable: env.home.join("Uninstall Evil.exe"),
        arguments: vec![],
        install_dir: app_dir.clone(),
        verify_executables: vec!["WorkBuddy.exe".into()],
    };
    assert!(
        !is_valid_windows_uninstaller_step(&outside_step, platform.as_ref()),
        "uninstaller outside verified install_dir must be rejected"
    );

    let registry = Arc::new(StubWindowsRegistry {
        entries: vec![
            // Non-ASCII Turkish capital dotted I (`İ` expands UTF-8 length in `to_lowercase()`) must not panic
            WindowsUninstallRegistryEntry {
                display_name: "Unicode Safe".into(),
                install_location: String::new(),
                display_icon: String::new(),
                uninstall_string: r"D:\İstanbul Apps\Uninstall Test.exe /S".into(),
            },
            WindowsUninstallRegistryEntry {
                display_name: "WorkBuddy 5.12.2".into(),
                install_location: String::new(),
                display_icon: format!("{},0", app_dir.join("WorkBuddy.exe").display()),
                uninstall_string: format!("\"{}\" /currentuser", uninstaller_exe.display()),
            },
        ],
    });

    let profiles = BuiltInClientRules::profiles_for(platform.as_ref(), None);
    let lister = StubProcessLister::new(vec![]);
    let planner = UninstallPlanner::new(
        Arc::clone(&platform),
        None,
        Some(profiles),
        None,
        None,
        Some(lister.clone()),
        None,
    )
    .with_windows_registry(registry);

    let plan = planner
        .plan("workbuddy", false, false, &|| false)
        .expect("plan");
    let app_entry = plan
        .entries
        .iter()
        .find(|e| e.kind == UninstallEntryKind::AppBundle)
        .expect("app entry");
    assert!(
        app_entry.is_native_uninstaller(),
        "registered Windows app must use native official uninstaller instead of Recycle Bin"
    );
    assert!(
        plan.warning_messages
            .iter()
            .any(|m| m.key == "core.uninstall.warn.windowsNativeUninstaller"),
        "plan should warn that official uninstaller wizard will launch"
    );

    // Case 1: user cancels wizard -> residue MUST be skipped and stay intact
    let cancel_runner = Arc::new(StubNativeRunner {
        succeed: false,
        calls: Mutex::new(Vec::new()),
    });
    let executor_cancel = UninstallExecutor::new(
        Arc::clone(&platform),
        None,
        None,
        Some(lister.clone()),
        Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
        None,
    )
    .with_windows_uninstaller_runner(cancel_runner.clone());

    let cancel_res = executor_cancel.execute(&plan, &|| false);
    assert_eq!(cancel_runner.calls.lock().unwrap().len(), 1);
    assert_eq!(cancel_res.package_outcomes.len(), 1);
    assert!(!cancel_res.package_outcomes[0].success);
    assert!(cancel_res.trashed.is_empty(), "residue must not be trashed if wizard was cancelled");
    assert!(residue_dir.exists(), "residue directory must stay intact on wizard cancel");

    // Case 2: wizard succeeds -> app dir NOT trashed via TrashCleaner, residue IS moved to mock trash
    let ok_runner = Arc::new(StubNativeRunner {
        succeed: true,
        calls: Mutex::new(Vec::new()),
    });
    let executor_ok = UninstallExecutor::new(
        Arc::clone(&platform),
        None,
        None,
        Some(lister),
        Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
        None,
    )
    .with_windows_uninstaller_runner(ok_runner.clone());

    let ok_res = executor_ok.execute(&plan, &|| false);
    assert_eq!(ok_runner.calls.lock().unwrap().len(), 1);
    assert_eq!(ok_res.package_outcomes.len(), 1);
    assert!(ok_res.package_outcomes[0].success);
    assert!(
        ok_res
            .trashed
            .iter()
            .all(|r| r.entry.kind != UninstallEntryKind::AppBundle),
        "app directory must NOT be moved to Recycle Bin when handled by native uninstaller"
    );
    assert!(!residue_dir.exists(), "updater residue should be moved to Recycle Bin after wizard succeeds");
}
