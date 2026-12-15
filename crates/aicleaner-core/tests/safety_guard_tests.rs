use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use aicleaner_core::models::{
    InventorySourceKind, InventorySourceTrust, ResolvedInventorySource, RuleSafetyProfile,
    ScanTargetMode,
};
use aicleaner_core::platform::{
    FileIdentity, FileKind, FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformFileError,
    PlatformKind, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::safety::{
    FileCleanupSnapshot, PlatformSafetyPolicy, SafetyGuard, TempLockPolicy,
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
        let raw_root = std::env::temp_dir().join(format!("aicl-rust-{prefix}-{pid}-{id}"));
        let _ = fs::remove_dir_all(&raw_root);
        fs::create_dir_all(&raw_root).expect("create sandbox root");
        let root = fs::canonicalize(&raw_root).unwrap_or(raw_root);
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
        fs::write(&path, vec![b'x'; bytes]).expect("write file");
        path
    }

    #[cfg(unix)]
    fn create_symlink(&self, rel: &str, destination: &Path) -> PathBuf {
        let path = self.home.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        std::os::unix::fs::symlink(destination, &path).expect("create symlink");
        path
    }
}

impl Drop for TestSandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn blocks_system_and_home_root_paths() {
    let sandbox = TestSandbox::new("sys-roots");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    #[cfg(windows)]
    let system_paths: Vec<PathBuf> = vec![HostPlatformAdapter::new().startup_volume_path()];
    #[cfg(not(windows))]
    let system_paths: Vec<PathBuf> = vec![
        PathBuf::from("/"),
        PathBuf::from("/System"),
        PathBuf::from("/System/Library"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/etc/hosts"),
    ];

    let mut blocked = system_paths;
    blocked.extend([
        sandbox.home.clone(),
        sandbox.home.join("Desktop"),
        sandbox.home.join("Documents"),
        sandbox.home.join("Downloads"),
        sandbox.home.join(".ssh/id_rsa"),
        sandbox.home.join("Library/Keychains/login.keychain-db"),
        sandbox.home.join("Library/Preferences/com.example.plist"),
        sandbox.home.join("Library/HTTPStorages/com.openai.chat"),
    ]);

    for path in blocked {
        let decision = guard.validate_target(&path);
        assert!(
            !decision.is_allowed(),
            "expected high-risk path to be blocked: {}",
            path.display()
        );
    }
}

#[test]
fn blocks_ai_client_root_directories() {
    let sandbox = TestSandbox::new("client-roots");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    let client_roots = [
        sandbox.create_dir(".claude"),
        sandbox.create_dir(".codex"),
        sandbox.create_dir(".cursor"),
        sandbox.create_dir("Library/Application Support/Cursor"),
        sandbox.create_dir("Library/Application Support/Claude"),
        sandbox.create_dir("Library/Application Support/Codex"),
    ];

    for root in client_roots {
        assert!(
            !guard.validate_target(&root).is_allowed(),
            "client root must not be cleanable as a whole: {}",
            root.display()
        );
    }
}

#[test]
fn blocks_credentials_configs_and_databases() {
    let sandbox = TestSandbox::new("creds-dbs");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    let protected_files = [
        ".claude/settings.json",
        ".claude/CLAUDE.md",
        ".codex/auth.json",
        ".codex/auth.json.backup-20260101",
        ".codex/config.toml",
        ".codex/memories_1.sqlite",
        ".local/share/opencode/opencode.db",
        ".local/share/opencode/opencode.db-wal",
        "custom-temp/.env",
        "custom-temp/.env.production",
        "custom-temp/my_openai_api_key.txt",
        "custom-temp/oauth_token.json",
        "custom-temp/client_secret.yaml",
        "custom-temp/private.pem",
        "Library/Application Support/Claude/claude_desktop_config.json",
        "Library/Application Support/Cursor/Cookies",
        "Library/Application Support/Cursor/state.vscdb",
    ];

    for rel in protected_files {
        let file = sandbox.create_file(rel, 64);
        assert!(
            !guard.validate_target(&file).is_allowed(),
            "expected sensitive file to be protected: {rel}"
        );
    }

    let protected_dirs = [
        "Library/Application Support/Cursor/Local Storage",
        "Library/Application Support/Cursor/Session Storage",
        "Library/Application Support/Cursor/IndexedDB",
        "Library/Application Support/Cursor/globalStorage",
        ".claude/projects",
        ".claude/skills",
        ".codex/memories",
    ];

    for rel in protected_dirs {
        let dir = sandbox.create_dir(rel);
        assert!(
            !guard.validate_target(&dir).is_allowed(),
            "expected sensitive dir to be protected: {rel}"
        );
    }
}

#[test]
fn allows_safe_cache_log_temp_dirs_and_urlcache_exception() {
    let sandbox = TestSandbox::new("safe-caches");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    let safe_dirs = [
        sandbox.create_dir(".claude/paste-cache"),
        sandbox.create_dir(".claude/debug"),
        sandbox.create_dir("Library/Application Support/Cursor/GPUCache"),
        sandbox.create_dir("Library/Application Support/Codex/Crashpad"),
        sandbox.create_dir("Library/Caches/com.openai.codex"),
    ];

    for dir in safe_dirs {
        let decision = guard.validate_target(&dir);
        assert!(
            decision.is_allowed(),
            "safe cache/log dir should be allowed: {} -> {:?}",
            dir.display(),
            decision
        );
    }

    let url_cache_db = sandbox.create_file("Library/Caches/com.openai.codex/Cache.db", 256);
    assert!(guard.validate_entry(&url_cache_db, false).is_allowed());

    let custom_db = sandbox.create_file("custom-dir/Cache.db", 256);
    assert!(!guard.validate_entry(&custom_db, false).is_allowed());
}

#[cfg(unix)]
#[test]
fn blocks_symlink_pointing_outside_or_to_protected_file() {
    let sandbox = TestSandbox::new("symlinks");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    let secret_file = sandbox.create_file("vault/auth.json", 64);
    let benign_outside = sandbox.create_file("outside/normal.log", 64);

    let link_to_secret = sandbox.create_symlink(".claude/debug/sneaky.log", &secret_file);
    let link_outside = sandbox.create_symlink(".claude/debug/escape.log", &benign_outside);

    assert!(!guard.validate_target(&link_to_secret).is_allowed());
    assert!(!guard.validate_target(&link_outside).is_allowed());
}

fn make_skill_mount_fixture(prefix: &str) -> TestSandbox {
    let sandbox = TestSandbox::new(prefix);
    sandbox.create_dir(".agents/skills/live-skill");
    sandbox.create_dir(".trae/skills/real-dir");
    #[cfg(unix)]
    {
        let skills_root = sandbox.home.join(".trae/skills");
        std::os::unix::fs::symlink(
            "../../.agents/skills/missing-skill",
            skills_root.join("dangling"),
        )
        .expect("dangling link");
        std::os::unix::fs::symlink(
            "../../.agents/skills/live-skill",
            skills_root.join("live-skill"),
        )
        .expect("live link");
        std::os::unix::fs::symlink(
            ".agents/skills/missing-too",
            sandbox.home.join("outside-link"),
        )
        .expect("outside link");
    }
    sandbox
}

fn trae_root_key(sandbox: &TestSandbox, platform: &dyn PlatformAdapter) -> HashSet<String> {
    let mut set = HashSet::new();
    set.insert(PlatformPath::comparison_key(
        &PlatformPath::normalize_path(&sandbox.home.join(".trae/skills")),
        platform.paths_are_case_insensitive(),
    ));
    set
}

#[cfg(unix)]
#[test]
fn skill_mount_allows_dangling_link_inside_root_and_rejects_violations() {
    let sandbox = make_skill_mount_fixture("skill-mount");
    let platform = Arc::new(HostPlatformAdapter::new());
    let roots = trae_root_key(&sandbox, platform.as_ref());
    let guard_with_roots =
        SafetyGuard::new(platform.clone(), Some(sandbox.home.clone()), roots);

    // 1. Dangling link inside verified root is allowed
    let dangling = sandbox.home.join(".trae/skills/dangling");
    let allowed = guard_with_roots.validate_target_with_profile(&dangling, RuleSafetyProfile::SkillMount);
    assert!(allowed.is_allowed(), "expected allowed, got {:?}", allowed);

    // 2. Empty roots fail-closed
    let empty_guard = SafetyGuard::for_home(sandbox.home.clone());
    let empty_decision =
        empty_guard.validate_target_with_profile(&dangling, RuleSafetyProfile::SkillMount);
    assert_eq!(
        empty_decision.localized_reason().map(|m| m.key.as_str()),
        Some("safety.skillMount.outsideRoot")
    );

    // 3. Link outside verified root rejected
    let outside = sandbox.home.join("outside-link");
    let outside_decision =
        guard_with_roots.validate_target_with_profile(&outside, RuleSafetyProfile::SkillMount);
    assert_eq!(
        outside_decision.localized_reason().map(|m| m.key.as_str()),
        Some("safety.skillMount.outsideRoot")
    );

    // 4. Live target link rejected
    let live = sandbox.home.join(".trae/skills/live-skill");
    let live_decision =
        guard_with_roots.validate_target_with_profile(&live, RuleSafetyProfile::SkillMount);
    assert_eq!(
        live_decision.localized_reason().map(|m| m.key.as_str()),
        Some("safety.skillMount.notDangling")
    );

    // 5. Dangling link pointing to hard-protected ~/.ssh blocked
    let ssh_link = sandbox.home.join(".trae/skills/dangling-ssh");
    std::os::unix::fs::symlink("../../.ssh/id_rsa_missing", &ssh_link).expect("ssh link");
    let ssh_decision =
        guard_with_roots.validate_target_with_profile(&ssh_link, RuleSafetyProfile::SkillMount);
    assert!(!ssh_decision.is_allowed());
}

#[test]
fn skill_mount_treats_real_directories_like_standard() {
    let sandbox = make_skill_mount_fixture("skill-mount-real-dir");
    let platform = Arc::new(HostPlatformAdapter::new());
    let roots = trae_root_key(&sandbox, platform.as_ref());
    let guard = SafetyGuard::new(platform, Some(sandbox.home.clone()), roots);
    let dir = sandbox.home.join(".trae/skills/real-dir");
    let via_skill_mount = guard.validate_target_with_profile(&dir, RuleSafetyProfile::SkillMount);
    let via_standard = guard.validate_target_with_profile(&dir, RuleSafetyProfile::Standard);
    assert_eq!(via_skill_mount.is_allowed(), via_standard.is_allowed());
    assert_eq!(via_skill_mount.block_reason(), via_standard.block_reason());
}

#[test]
fn skill_mount_root_keys_includes_only_cleanable_skills_roots() {
    let sandbox = make_skill_mount_fixture("skill-mount-keys");
    let platform = HostPlatformAdapter::new();
    let allowed_url = sandbox.home.join(".trae/skills");
    let unverified_url = sandbox.home.join(".unverified/skills");
    let mcp_url = sandbox.home.join(".claude/mcp.json");

    let sources = vec![
        ResolvedInventorySource {
            source_id: "s-allowed".into(),
            client_id: "trae".into(),
            kind: InventorySourceKind::SkillsRoot,
            path: allowed_url.clone(),
            format: None,
            servers: Vec::new(),
            trust: InventorySourceTrust::BuiltIn,
            allows_cleanup: true,
        },
        ResolvedInventorySource {
            source_id: "s-unverified".into(),
            client_id: "local-plugin".into(),
            kind: InventorySourceKind::SkillsRoot,
            path: unverified_url.clone(),
            format: None,
            servers: Vec::new(),
            trust: InventorySourceTrust::LocalUnverified,
            allows_cleanup: false,
        },
        ResolvedInventorySource {
            source_id: "s-mcp".into(),
            client_id: "claude-code".into(),
            kind: InventorySourceKind::McpConfig,
            path: mcp_url.clone(),
            format: None,
            servers: Vec::new(),
            trust: InventorySourceTrust::BuiltIn,
            allows_cleanup: true,
        },
    ];

    let keys = SafetyGuard::skill_mount_root_keys(&sources, &platform);
    let allowed_key = PlatformPath::comparison_key(
        &PlatformPath::normalize_path(&allowed_url),
        platform.paths_are_case_insensitive(),
    );
    let unverified_key = PlatformPath::comparison_key(
        &PlatformPath::normalize_path(&unverified_url),
        platform.paths_are_case_insensitive(),
    );
    let mcp_key = PlatformPath::comparison_key(
        &PlatformPath::normalize_path(&mcp_url),
        platform.paths_are_case_insensitive(),
    );

    assert!(keys.contains(&allowed_key));
    assert!(!keys.contains(&unverified_key));
    assert!(!keys.contains(&mcp_key));
}

#[test]
fn skill_copy_allows_config_yml_inside_verified_root_but_blocks_hard_protected_and_non_dirs() {
    let sandbox = make_skill_mount_fixture("skill-copy");
    let platform = Arc::new(HostPlatformAdapter::new());
    let guard_with_roots = SafetyGuard::new(
        platform.clone(),
        Some(sandbox.home.clone()),
        trae_root_key(&sandbox, platform.as_ref()),
    );

    let skill_dir = sandbox.home.join(".trae/skills/real-dir");
    sandbox.create_file(".trae/skills/real-dir/.github/ISSUE_TEMPLATE/config.yml", 24);

    let allowed = guard_with_roots.validate_target_recursively(
        &skill_dir,
        false,
        RuleSafetyProfile::SkillCopy,
    );
    assert!(allowed.is_allowed(), "expected allowed, got {:?}", allowed);

    // Fail-closed when roots empty
    let empty_guard = SafetyGuard::for_home(sandbox.home.clone());
    let blocked_empty =
        empty_guard.validate_target_with_profile(&skill_dir, RuleSafetyProfile::SkillCopy);
    assert_eq!(
        blocked_empty.localized_reason().map(|m| m.key.as_str()),
        Some("safety.skillCopy.outsideRoot")
    );

    // Regular file and missing path fail-closed
    let regular_file = sandbox.create_file(".trae/skills/notes.txt", 12);
    assert_eq!(
        guard_with_roots
            .validate_target_with_profile(&regular_file, RuleSafetyProfile::SkillCopy)
            .localized_reason()
            .map(|m| m.key.as_str()),
        Some("safety.skillCopy.notDirectory")
    );
    let missing_path = sandbox.home.join(".trae/skills/does-not-exist");
    assert_eq!(
        guard_with_roots
            .validate_target_with_profile(&missing_path, RuleSafetyProfile::SkillCopy)
            .localized_reason()
            .map(|m| m.key.as_str()),
        Some("safety.skillCopy.notDirectory")
    );

    // Same-root symlink blocked under .skillCopy
    #[cfg(unix)]
    {
        let same_root_link = sandbox.home.join(".trae/skills/link-to-real");
        std::os::unix::fs::symlink("real-dir", &same_root_link).expect("same root link");
        assert_eq!(
            guard_with_roots
                .validate_target_with_profile(&same_root_link, RuleSafetyProfile::SkillCopy)
                .localized_reason()
                .map(|m| m.key.as_str()),
            Some("safety.skillCopy.symlinkBlocked")
        );
    }

    // Hard-protected credentials still blocked inside .skillCopy
    sandbox.create_file(".trae/skills/real-dir/auth.json", 16);
    assert!(!guard_with_roots
        .validate_target_recursively(&skill_dir, false, RuleSafetyProfile::SkillCopy)
        .is_allowed());
}

#[test]
fn risk_override_protects_versioned_codex_state_database_and_sidecars() {
    let sandbox = TestSandbox::new("codex-state-db");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    for suffix in ["", "-wal", "-shm", "-journal"] {
        let file = sandbox.create_file(&format!(".codex/state_5.sqlite{suffix}"), 16);
        assert!(!guard.validate_user_override_target(&file).is_allowed());
    }
}

#[test]
fn dev_cache_profile_exempts_descendant_heuristics_while_keeping_hard_invariants() {
    let sandbox = TestSandbox::new("dev-cache");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    assert!(!guard
        .validate_target_with_profile(&sandbox.home, RuleSafetyProfile::DevCache)
        .is_allowed());
    let client_root = sandbox.create_dir(".claude");
    assert!(!guard
        .validate_target_with_profile(&client_root, RuleSafetyProfile::DevCache)
        .is_allowed());
    #[cfg(unix)]
    assert!(!guard
        .validate_target_with_profile(Path::new("/etc"), RuleSafetyProfile::DevCache)
        .is_allowed());

    let cache_root = sandbox.create_dir("dev-cache/target");
    sandbox.create_file("dev-cache/target/autogenerated/commands/foo.rs", 64);
    sandbox.create_file("dev-cache/target/.git/config", 32);
    sandbox.create_file("dev-cache/target/hooks/pre-push", 16);
    sandbox.create_file("dev-cache/target/config.toml", 16);
    sandbox.create_file("dev-cache/target/settings.json", 16);
    sandbox.create_file("dev-cache/target/passwords.rs", 16);
    sandbox.create_file("dev-cache/target/cert.pem", 16);
    sandbox.create_file("dev-cache/target/.env", 16);
    sandbox.create_file("dev-cache/target/cache.db", 16);
    sandbox.create_file("dev-cache/target/.cargo-lock", 0);

    assert!(!guard
        .validate_target_recursively(&cache_root, false, RuleSafetyProfile::Standard)
        .is_allowed());
    assert!(guard
        .validate_target_recursively(&cache_root, false, RuleSafetyProfile::DevCache)
        .is_allowed());

    #[cfg(unix)]
    {
        let target_js = sandbox.create_file("dev-cache/target/deps/apikey.js", 24);
        sandbox.create_symlink("dev-cache/target/bin-link", &target_js);
        assert!(guard
            .validate_target_recursively(&cache_root, false, RuleSafetyProfile::DevCache)
            .is_allowed());
    }

    // Hard invariants: .sock, symlink-to-.ssh, .gnupg still blocked
    let sock_file = sandbox.create_file("dev-cache/target/agent.sock", 8);
    assert!(!guard
        .validate_target_recursively(&cache_root, false, RuleSafetyProfile::DevCache)
        .is_allowed());
    fs::remove_file(&sock_file).expect("remove sock");

    #[cfg(unix)]
    {
        let ssh_key = sandbox.create_file(".ssh/id_ed25519", 32);
        let ssh_link = sandbox.create_symlink("dev-cache/target/ssh-link", &ssh_key);
        assert!(!guard
            .validate_target_recursively(&cache_root, false, RuleSafetyProfile::DevCache)
            .is_allowed());
        fs::remove_file(&ssh_link).expect("remove ssh link");
    }

    sandbox.create_file("dev-cache/target/nested/.gnupg/pubring.kbx", 16);
    assert!(!guard
        .validate_target_recursively(&cache_root, false, RuleSafetyProfile::DevCache)
        .is_allowed());
}

#[cfg(unix)]
#[test]
fn blocked_system_exact_roots_and_case_insensitive_matching() {
    let sandbox = TestSandbox::new("macos-exact");
    let platform = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Macos));
    let guard = SafetyGuard::for_platform(platform);

    for exact_root in [
        "/Library/Preferences",
        "/Library/Keychains",
        "/private/var/db",
        "/var/db",
        "/private/var/root",
        "/var/root",
        "/LIBRARY/PREFERENCES",
        "/SYSTEM/nonexistent-security-probe",
        "/PRIVATE/VAR/ROOT/sub",
    ] {
        let path = Path::new(exact_root);
        assert!(!guard.validate_target(path).is_allowed(), "validate_target {exact_root}");
        assert!(
            !guard.validate_built_in_container(path).is_allowed(),
            "validate_built_in_container {exact_root}"
        );
        assert!(
            !guard.validate_repo_scan_root(path).is_allowed(),
            "validate_repo_scan_root {exact_root}"
        );
        assert!(
            !guard.validate_uninstall_target(path).is_allowed(),
            "validate_uninstall_target {exact_root}"
        );
    }
}

#[test]
fn validate_built_in_container_blocks_generic_roots_and_plugin_rules_block_personal_dirs() {
    let sandbox = TestSandbox::new("container-roots");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    for generic_root in [
        "Desktop",
        "Documents",
        "Downloads",
        "Library",
        "Library/Application Support",
        ".config",
        ".local/share",
    ] {
        let dir = sandbox.create_dir(generic_root);
        assert!(
            !guard.validate_built_in_container(&dir).is_allowed(),
            "validate_built_in_container must block ~/{generic_root}"
        );
    }

    let claude_root = sandbox.create_dir(".claude");
    assert!(guard.validate_built_in_container(&claude_root).is_allowed());
    assert!(!guard.validate_target(&claude_root).is_allowed());

    // Plugin rule cannot scan ~/Documents/sub or container ~/.claude directly
    let docs_sub = sandbox.create_dir("Documents/my-notes");
    assert!(!guard
        .validate_plugin_rule_target(&docs_sub, ScanTargetMode::Children, RuleSafetyProfile::Standard)
        .is_allowed());
    assert!(!guard
        .validate_plugin_rule_target(
            &claude_root,
            ScanTargetMode::Children,
            RuleSafetyProfile::Standard
        )
        .is_allowed());
}

#[test]
fn recursive_validation_fails_closed_on_cancellation() {
    let sandbox = TestSandbox::new("cancel-walk");
    let guard = SafetyGuard::for_home(sandbox.home.clone());
    let dir = sandbox.create_dir("Library/Caches/TestApp/nested");
    sandbox.create_file("Library/Caches/TestApp/nested/blob.bin", 32);

    let target_decision = guard.validate_target_recursively_with_options(
        &dir,
        false,
        RuleSafetyProfile::Standard,
        &|| true,
        None,
        None,
    );
    assert!(!target_decision.is_allowed());
    assert_eq!(
        target_decision.localized_reason().map(|m| m.key.as_str()),
        Some("safety.cancelled")
    );

    let uninstall_decision = guard.validate_uninstall_target_recursively(&dir, &|| true);
    assert!(!uninstall_decision.is_allowed());
    assert_eq!(
        uninstall_decision.localized_reason().map(|m| m.key.as_str()),
        Some("safety.cancelled")
    );
}

#[test]
fn fuzzy_credential_keywords_ignore_pure_static_assets_while_blocking_real_credentials() {
    let sandbox = TestSandbox::new("fuzzy-creds");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    let icon_svg = sandbox.create_file("Library/Caches/TestApp/password-eye.svg", 64);
    let oauth_icon = sandbox.create_file("Library/Caches/TestApp/oauth-badge.png", 64);
    let oauth_types = sandbox.create_file("Library/Caches/TestApp/oauth.d.ts", 64);
    assert!(guard.validate_target(&icon_svg).is_allowed());
    assert!(guard.validate_target(&oauth_icon).is_allowed());
    assert!(guard.validate_target(&oauth_types).is_allowed());

    let secret_json = sandbox.create_file("Library/Caches/TestApp/api_key.json", 64);
    let oauth_txt = sandbox.create_file("Library/Caches/TestApp/oauth_tokens.txt", 64);
    let pem_file = sandbox.create_file("Library/Caches/TestApp/cert.pem", 64);
    let env_local = sandbox.create_file("Library/Caches/TestApp/.env.local", 64);
    assert!(!guard.validate_target(&secret_json).is_allowed());
    assert!(!guard.validate_target(&oauth_txt).is_allowed());
    assert!(!guard.validate_target(&pem_file).is_allowed());
    assert!(!guard.validate_target(&env_local).is_allowed());
}

#[test]
fn rebuildable_system_cache_dirs_allow_protected_subdir_names_on_linux_and_windows() {
    let sandbox = TestSandbox::new("rebuildable-caches");

    let linux_platform =
        Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Linux));
    let linux_guard = SafetyGuard::for_platform(linux_platform);
    let linux_cache_db = sandbox.create_dir(".cache/demo-app/databases");
    let linux_config_db = sandbox.create_dir(".config/demo-app/databases");
    assert!(linux_guard.validate_target(&linux_cache_db).is_allowed());
    assert!(!linux_guard.validate_target(&linux_config_db).is_allowed());

    let windows_platform = Arc::new(
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Windows),
    );
    let windows_guard = SafetyGuard::for_platform(windows_platform);
    let win_cache_db = sandbox.create_dir("AppData/Local/DemoApp/Cache/databases");
    let win_temp_db = sandbox.create_dir("AppData/Local/Temp/DemoApp/databases");
    let win_data_db = sandbox.create_dir("AppData/Local/DemoApp/databases");
    assert!(windows_guard.validate_target(&win_cache_db).is_allowed());
    assert!(windows_guard.validate_target(&win_temp_db).is_allowed());
    assert!(!windows_guard.validate_target(&win_data_db).is_allowed());
}

#[test]
fn windows_protects_browser_credentials_and_redirected_folders_regardless_of_case() {
    let sandbox = TestSandbox::new("win-policy");
    let redirected = sandbox.root.join("Company files");
    let mut env_overrides = HashMap::new();
    env_overrides.insert(
        "OneDriveCommercial".to_string(),
        PlatformPath::file_system_path(&redirected),
    );
    let mut adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Windows);
    adapter.environment_overrides = env_overrides;
    let guardrail = SafetyGuard::for_platform(Arc::new(adapter));

    let always_protected = [
        sandbox.home.join("appdata/roaming/miCroSOFt/desktop.log"),
        sandbox.home.join("AppData/Local/Microsoft/Credentials/blob"),
        sandbox
            .home
            .join("AppData/Local/Packages/OpenAI.ChatGPT-Desktop_123/LocalCache/cache.bin"),
        sandbox.home.join("AppData/Local/Google/Chrome/User Data/readme"),
        sandbox.home.join("AppData/Roaming/Mozilla/Firefox/readme"),
        sandbox.home.join("AppData/Roaming/KeePassXC/config.ini"),
        sandbox.home.join("AppData/Roaming/gnupg/pubring.kbx"),
        sandbox.home.join("AppData/Roaming/Cursor"),
        sandbox.home.join("AppData/Local/Ollama"),
        sandbox.home.join("OneDrive/notes.txt"),
        sandbox.home.join("OneDrive - Contoso/deck.pptx"),
        sandbox.home.join("NTUSER.DAT"),
        redirected.join("Project/report.txt"),
        sandbox.home.join("AppData/Roaming/Cursor/User/snippets/swift.json"),
        sandbox.home.join("AppData/Roaming/WorkDaddy/accounts/active.json"),
        sandbox
            .home
            .join("AppData/Roaming/anythingllm-desktop/storage/vector.bin"),
        sandbox.home.join("AppData/Local/Zed/db/threads.bin"),
        sandbox.home.join(".ollama/id_ed25519"),
    ];

    for item in always_protected {
        assert!(!guardrail.validate_target(&item).is_allowed(), "{}", item.display());
        assert!(
            !guardrail.validate_user_override_target(&item).is_allowed(),
            "{}",
            item.display()
        );
    }

    assert!(guardrail
        .validate_built_in_container(&sandbox.home.join("AppData/Local/Ollama"))
        .is_allowed());

    let allowed = [
        sandbox.home.join("AppData/Local/Ollama/app.log"),
        sandbox.home.join("AppData/Roaming/Cursor/Cache"),
        sandbox.home.join("AppData/Local/Zed/logs/Zed.log"),
    ];
    for item in allowed {
        let decision = guardrail.validate_target(&item);
        assert!(decision.is_allowed(), "{} -> {:?}", item.display(), decision);
    }
}

#[test]
fn windows_rejects_reparse_ancestors_and_busy_files() {
    let sandbox = TestSandbox::new("win-reparse");
    let busy = sandbox.create_file("agent-logs/busy.log", 12);
    let under_link = sandbox.create_file("reparse-root/child/payload.log", 6);

    let mut adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Windows);
    adapter.identity_override = Some(Arc::new(|path: &Path| {
        if path.file_name().and_then(|n| n.to_str()) == Some("reparse-root") {
            return Ok(Some(FileIdentity {
                kind: FileKind::ReparsePoint { tag: 0xA000_0003 },
                owner: None,
                volume_id: 1,
                file_id: 2,
                file_id_high: 0,
                size: 0,
                modified_timestamp: FileTimestamp::now(),
                changed_timestamp: None,
                created_timestamp: None,
                is_hidden_or_system: false,
                link_count: None,
            }));
        }
        Ok(None)
    }));
    adapter.active_lock_override = Some(Arc::new(|path: &Path| {
        path.file_name().and_then(|n| n.to_str()) == Some("busy.log")
    }));

    let guardrail = SafetyGuard::for_platform(Arc::new(adapter));
    assert!(!guardrail
        .validate_built_in_container(under_link.parent().unwrap())
        .is_allowed());
    assert!(!guardrail.validate_user_override_target(&under_link).is_allowed());
    assert!(!guardrail.validate_target(&busy).is_allowed());
    assert!(!guardrail
        .validate_target_recursively(busy.parent().unwrap(), true, RuleSafetyProfile::Standard)
        .is_allowed());
}

#[test]
fn windows_blocks_device_paths_other_users_and_preserves_long_valid_paths() {
    let sandbox = TestSandbox::new("win-device");
    let adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Windows);
    let policy = PlatformSafetyPolicy::new(&adapter, &sandbox.home);

    assert!(policy.violation("C:/Windows/System32/keep.log").is_some());
    assert!(policy.violation("C:/ProgramData/Vendor/data.bin").is_some());
    assert!(policy
        .violation("C:/Users/OtherUser/AppData/Local/Ollama/server.log")
        .is_some());
    assert!(policy.violation("C:/Cache/AUX.txt").is_some());
    assert!(policy.violation("C:/Cache/COM1/out.log").is_some());
    assert!(policy.violation("C:/Cache/log.txt:stream").is_some());
    assert!(policy.violation("C:/Cache/folder./output.log").is_some());
    assert!(policy.violation("//server/share/Cache/output.log").is_some());

    let long_dir = vec!["a".repeat(60); 6].join("/");
    assert!(policy
        .violation(&format!("C:/Cache/{long_dir}/output.log"))
        .is_none());
}

#[test]
fn linux_protects_xdg_keyrings_browser_profiles_and_package_roots() {
    let sandbox = TestSandbox::new("linux-policy");
    let sandbox_data = sandbox.root.join("redirected-data");
    let sandbox_config = sandbox.root.join("redirected-config");
    let sandbox_gpg = sandbox.root.join("custom-gnupg");

    let mut adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Linux);
    adapter.environment_overrides.insert(
        "XDG_DATA_HOME".into(),
        PlatformPath::file_system_path(&sandbox_data),
    );
    adapter.environment_overrides.insert(
        "XDG_CONFIG_HOME".into(),
        PlatformPath::file_system_path(&sandbox_config),
    );
    adapter.environment_overrides.insert(
        "GNUPGHOME".into(),
        PlatformPath::file_system_path(&sandbox_gpg),
    );
    let guardrail = SafetyGuard::for_platform(Arc::new(adapter));

    let always_protected = [
        sandbox_data.join("keyrings/default.keyring"),
        sandbox_data.join("kwalletd/kdewallet.kwl"),
        sandbox_data.join("Trash/files/retained.txt"),
        sandbox_config.join("chromium/Default/cache"),
        sandbox_config.join("google-chrome/Default/Cache"),
        sandbox_config.join("Cursor"),
        sandbox_gpg.join("private-keys-v1.d/key.key"),
        sandbox.home.join(".var/app/org.mozilla.firefox/cache"),
        sandbox.home.join(".var/app/org.keepassxc.KeePassXC/data/db"),
        sandbox.home.join(".var/app/dev.zed.Zed/data"),
        sandbox.home.join("snap/zed"),
        sandbox.home.join("snap/zed/current/.config"),
        sandbox.home.join("snap/firefox/common/.cache/mozilla"),
        sandbox_data.join("zed/db/threads.bin"),
        sandbox_config.join("zed/settings.json"),
        sandbox_config.join("Cursor/User/snippets/main.json"),
        sandbox_config.join("anythingllm-desktop/storage/vectors.bin"),
        sandbox
            .home
            .join(".var/app/dev.zed.Zed/config/zed/settings.json"),
        sandbox.home.join(".ollama/id_ed25519"),
    ];
    for item in always_protected {
        assert!(!guardrail.validate_target(&item).is_allowed(), "{}", item.display());
        assert!(
            !guardrail.validate_user_override_target(&item).is_allowed(),
            "{}",
            item.display()
        );
    }

    let allowed = [
        sandbox_data.join("zed/logs/Zed.log"),
        sandbox.home.join(".var/app/dev.zed.Zed/data/zed/logs/Zed.log"),
        sandbox
            .home
            .join(".var/app/com.cherry_ai.CherryStudio/config/CherryStudio/Cache"),
        sandbox.home.join("snap/zed/current/.cache/zed"),
    ];
    for item in allowed {
        let decision = guardrail.validate_target(&item);
        assert!(decision.is_allowed(), "{} -> {:?}", item.display(), decision);
    }
}

#[test]
fn linux_blocks_cross_mount_directories_during_recursive_validation() {
    let sandbox = TestSandbox::new("linux-cross-mount");
    let cache_dir = sandbox.create_dir("cache-dir");
    sandbox.create_file("cache-dir/mounted/file.log", 16);

    let mut adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Linux);
    let principal = HostPlatformAdapter::new().current_principal();
    adapter.identity_override = Some(Arc::new(move |path: &Path| {
        if path.file_name().and_then(|n| n.to_str()) == Some("mounted") {
            return Ok(Some(FileIdentity {
                kind: FileKind::Directory,
                owner: Some(principal.clone()),
                volume_id: 999_999,
                file_id: 42,
                file_id_high: 0,
                size: 0,
                modified_timestamp: FileTimestamp::now(),
                changed_timestamp: None,
                created_timestamp: None,
                is_hidden_or_system: false,
                link_count: None,
            }));
        }
        Ok(None)
    }));

    let guardrail = SafetyGuard::for_platform(Arc::new(adapter));
    let decision = guardrail.validate_target_recursively(
        &cache_dir,
        false,
        RuleSafetyProfile::Standard,
    );
    assert!(!decision.is_allowed());
    assert_eq!(
        decision.localized_reason().map(|m| m.key.as_str()),
        Some("safety.dirContainsMount")
    );
}

#[cfg(unix)]
#[test]
fn linux_blocks_system_virtual_files_other_homes_and_shared_tmp_root() {
    let sandbox = TestSandbox::new("linux-sys");
    let adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Linux);
    let guardrail = SafetyGuard::for_platform(Arc::new(adapter));

    assert!(!guardrail
        .validate_user_override_target(Path::new("/proc/1/fd/1"))
        .is_allowed());
    assert!(!guardrail
        .validate_user_override_target(Path::new("/sys/kernel/notes"))
        .is_allowed());
    assert!(!guardrail
        .validate_user_override_target(Path::new("/run/user/example.txt"))
        .is_allowed());
    assert!(!guardrail
        .validate_user_override_target(Path::new("/home/other-user/.cache/zed"))
        .is_allowed());
    assert!(!guardrail.validate_target(Path::new("/tmp")).is_allowed());
}

#[test]
fn macos_policy_protects_own_user_data_directory() {
    let sandbox = TestSandbox::new("own-data");
    let own_data_dir = sandbox.create_dir("Library/Application Support/AICleaner");
    let own_history =
        sandbox.create_file("Library/Application Support/AICleaner/cleanup-history.json", 16);

    let mut adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Macos);
    adapter.custom_user_data_directory = Some(own_data_dir.clone());
    let guardrail = SafetyGuard::for_platform(Arc::new(adapter));

    assert!(!guardrail.validate_target(&own_data_dir).is_allowed());
    assert!(!guardrail.validate_user_override_target(&own_history).is_allowed());
}

#[test]
fn safety_guard_fails_closed_on_identity_access_denied() {
    let sandbox = TestSandbox::new("access-denied");
    let denied_file = sandbox.create_file("Library/Caches/demo/denied.log", 8);

    let mut adapter =
        SandboxPlatformAdapter::new(sandbox.home.clone()).with_platform(PlatformKind::Macos);
    adapter.identity_override = Some(Arc::new(|path: &Path| {
        if path.file_name().and_then(|n| n.to_str()) == Some("denied.log") {
            return Err(PlatformFileError::AccessDenied(
                PlatformPath::file_system_path(path),
            ));
        }
        Ok(None)
    }));
    let guardrail = SafetyGuard::for_platform(Arc::new(adapter));

    assert!(!guardrail.validate_target(&denied_file).is_allowed());
    assert!(!guardrail
        .validate_target_recursively(&denied_file, false, RuleSafetyProfile::Standard)
        .is_allowed());
    assert!(!guardrail.validate_uninstall_target(&denied_file).is_allowed());
}

#[test]
fn uninstall_validation_allows_client_roots_and_residue_direct_children_but_blocks_sensitive_dirs() {
    let sandbox = TestSandbox::new("uninstall-guard");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    let claude_root = sandbox.create_dir(".claude");
    assert!(guard.validate_uninstall_target(&claude_root).is_allowed());

    let pref_plist = sandbox.create_file("Library/Preferences/com.example.ai.plist", 16);
    assert!(guard.validate_uninstall_target(&pref_plist).is_allowed());

    let pref_nested = sandbox.create_file("Library/Preferences/nested/deep.plist", 16);
    assert!(!guard.validate_uninstall_target(&pref_nested).is_allowed());

    let ssh_key = sandbox.create_file(".ssh/id_ed25519", 32);
    assert!(!guard.validate_uninstall_target(&ssh_key).is_allowed());

    let home_docs = sandbox.create_dir("Documents");
    assert!(!guard.validate_uninstall_target(&home_docs).is_allowed());
    assert!(!guard.validate_uninstall_target(&sandbox.home).is_allowed());

    // Uninstall recursive check blocks nested .ssh inside client root
    let dirty_client = sandbox.create_dir(".demo-client");
    sandbox.create_file(".demo-client/sub/.ssh/id_rsa", 32);
    let rec = guard.validate_uninstall_target_recursively(&dirty_client, &|| false);
    assert!(!rec.is_allowed());
    assert_eq!(
        rec.localized_reason().map(|m| m.key.as_str()),
        Some("safety.dirContainsSystemCred")
    );
}

#[test]
fn repo_scan_root_validation_remaps_reasons_and_blocks_cloud_sync() {
    let sandbox = TestSandbox::new("repo-root");
    let guard = SafetyGuard::for_home(sandbox.home.clone());

    assert_eq!(
        guard
            .validate_repo_scan_root(&sandbox.home)
            .localized_reason()
            .map(|m| m.key.as_str()),
        Some("safety.repoRoot.homeDir")
    );
    #[cfg(windows)]
    let expected_documents_key = Some("safety.platform.systemOrSyncProtected");
    #[cfg(not(windows))]
    let expected_documents_key = Some("safety.repoRoot.topLevelUserDir");
    assert_eq!(
        guard
            .validate_repo_scan_root(&sandbox.create_dir("Documents"))
            .localized_reason()
            .map(|m| m.key.as_str()),
        expected_documents_key
    );
    assert_eq!(
        guard
            .validate_repo_scan_root(&sandbox.create_dir("Library"))
            .localized_reason()
            .map(|m| m.key.as_str()),
        Some("safety.repoRoot.topLevelUserDir")
    );
    assert_eq!(
        guard
            .validate_repo_scan_root(&sandbox.create_dir(".claude"))
            .localized_reason()
            .map(|m| m.key.as_str()),
        Some("safety.repoRoot.builtInClientDir")
    );
    assert_eq!(
        guard
            .validate_repo_scan_root(&sandbox.create_dir("Dropbox/code"))
            .localized_reason()
            .map(|m| m.key.as_str()),
        Some("safety.repoRoot.cloudSyncProtected")
    );

    let workspace_dir = sandbox.create_dir("workspace/my-repo");
    assert!(guard.validate_repo_scan_root(&workspace_dir).is_allowed());
}

#[test]
fn temp_lock_policy_detects_runtime_markers_recent_locks_and_active_locks() {
    let sandbox = TestSandbox::new("temp-lock");
    let dir = sandbox.create_dir("tmp-task");
    sandbox.create_file("tmp-task/.task_lock", 0);

    let platform = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()));
    let guard = SafetyGuard::for_platform(platform.clone());
    let policy = TempLockPolicy::new(platform.platform(), 24, &[]);

    let decision = guard.validate_target_recursively_with_options(
        &dir,
        false,
        RuleSafetyProfile::Standard,
        &|| false,
        Some(&policy),
        None,
    );
    assert!(!decision.is_allowed());
    assert_eq!(
        decision.localized_reason().map(|m| m.key.as_str()),
        Some("safety.workspace.activeTaskLock")
    );
}

#[test]
fn snapshot_root_identity_allows_descendant_mutation_but_blocks_root_replacement() {
    let sandbox = TestSandbox::new("snapshot-root");
    let active_dir = sandbox.create_dir("active-session");
    sandbox.create_file("active-session/a.log", 16);
    let platform = SandboxPlatformAdapter::new(sandbox.home.clone());

    let snapshot =
        FileCleanupSnapshot::capture(&active_dir, &platform).expect("capture snapshot");
    assert!(snapshot.modified_at.is_some());
    assert!(snapshot.change_reason_detail(&active_dir, &platform).is_none());

    // Mutating descendants fails full change_reason_detail, but passes root_identity_change_reason.
    sandbox.create_file("active-session/b.log", 32);
    assert_eq!(
        snapshot
            .change_reason_detail(&active_dir, &platform)
            .map(|d| d.localized.key),
        Some("core.cleanup.itemModified".to_string())
    );
    assert!(snapshot
        .root_identity_change_reason(&active_dir, &platform)
        .is_none());

    // Replacing the root directory itself MUST be blocked.
    let backup = sandbox.home.join("active-session-old");
    fs::rename(&active_dir, &backup).expect("move old dir");
    sandbox.create_dir("active-session");
    let replaced = snapshot
        .root_identity_change_reason(&active_dir, &platform)
        .expect("root replacement must be detected");
    assert_eq!(replaced.localized.key, "core.cleanup.itemReplaced");
}

#[test]
fn audit_hardening_rejects_relative_paths_skill_parent_traversal_and_wildcard_prefix_escapes() {
    let sandbox = make_skill_mount_fixture("audit-safety");
    let platform = Arc::new(HostPlatformAdapter::new());
    let guard = SafetyGuard::new(
        platform.clone(),
        Some(sandbox.home.clone()),
        trae_root_key(&sandbox, platform.as_ref()),
    );

    // #8: Relative paths must fail closed in validate_target & validate_uninstall_target.
    assert!(
        !guard.validate_target(Path::new("relative/cache")).is_allowed(),
        "relative target path must be blocked"
    );
    assert!(
        !guard
            .validate_uninstall_target(Path::new("./relative/app"))
            .is_allowed(),
        "relative uninstall path must be blocked"
    );

    // #7: `<skillsRoot>/..` must never be treated as a direct child of `skillsRoot`.
    let traversal = sandbox.home.join(".trae/skills/..");
    assert!(
        !guard
            .validate_target_with_profile(&traversal, RuleSafetyProfile::SkillCopy)
            .is_allowed(),
        "skillCopy traversal via .. must be blocked"
    );
    assert!(
        !guard
            .validate_target_with_profile(&traversal, RuleSafetyProfile::SkillMount)
            .is_allowed(),
        "skillMount traversal via .. must be blocked"
    );

    // #3: First-level wildcard prefix under home matching protected subtrees must be blocked.
    assert!(
        !guard
            .validate_plugin_rule_target(
                &sandbox.home.join("Doc*/Notes"),
                ScanTargetMode::Children,
                RuleSafetyProfile::Standard,
            )
            .is_allowed(),
        "wildcard prefix matching Documents must be blocked"
    );
    assert!(
        !guard
            .validate_plugin_rule_target(
                &sandbox.home.join(".ss*/keys"),
                ScanTargetMode::Children,
                RuleSafetyProfile::Standard,
            )
            .is_allowed(),
        "wildcard prefix matching .ssh must be blocked"
    );
    assert!(
        !guard
            .validate_plugin_rule_target(
                &sandbox.home.join(".claud*"),
                ScanTargetMode::Children,
                RuleSafetyProfile::Standard,
            )
            .is_allowed(),
        "wildcard prefix matching whole built-in client root .claude must be blocked"
    );
    // Non-matching safe concrete plugin path remains allowed across macOS, Linux, and Windows.
    assert!(
        guard
            .validate_plugin_rule_target(
                &sandbox.home.join(".my-custom-ai-plugin/cache"),
                ScanTargetMode::Children,
                RuleSafetyProfile::Standard,
            )
            .is_allowed(),
        "safe plugin cache under its own directory should remain allowed"
    );
    // On POSIX, a non-matching wildcard under a plugin's own directory remains allowed;
    // on Windows, `*` is an illegal filename character rejected by WindowsPlatformPolicy.
    let wildcard_decision = guard.validate_plugin_rule_target(
        &sandbox.home.join(".my-custom-ai-plugin/cache-*"),
        ScanTargetMode::Children,
        RuleSafetyProfile::Standard,
    );
    #[cfg(unix)]
    assert!(
        wildcard_decision.is_allowed(),
        "safe plugin wildcard under its own directory should remain allowed on POSIX"
    );
    #[cfg(windows)]
    assert!(
        !wildcard_decision.is_allowed(),
        "wildcard character in concrete path must remain blocked by WindowsPlatformPolicy"
    );
}
