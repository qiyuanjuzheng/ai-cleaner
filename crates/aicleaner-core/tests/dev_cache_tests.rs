use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aicleaner_core::dev_cache::{
    DevCacheActionKind, DevCacheCatalog, DevCacheCleaner, DevCacheCleanerError,
    DevCacheExecuteStatus, DevCacheItemStatus, DevCacheScanner, DevCacheScope, DevCacheToolID,
};
use aicleaner_core::models::ScanCategory;
use aicleaner_core::platform::{
    FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::process::{ProcessLaunching, ProcessRunResult};
use aicleaner_core::safety::{PlatformTrashPerformer, SafetyGuard};
use aicleaner_core::storage::{
    CleanupHistoryStore, CleanupOperationKind, ExcludedItemRecord, ExcludedItemStore,
    ProjectProtectionStore, RepoRootStore,
};
use aicleaner_core::uninstall::RunningProcessListing;

struct TempDirGuard {
    root: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "aicleaner-devcache-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let canonical = fs::canonicalize(&root).unwrap_or(root);
        Self { root: canonical }
    }

    fn write(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&path, bytes).unwrap();
        path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct StubProcessLister {
    executables: Mutex<Vec<String>>,
}

impl StubProcessLister {
    fn new(executables: Vec<String>) -> Self {
        Self {
            executables: Mutex::new(executables),
        }
    }
}

impl RunningProcessListing for StubProcessLister {
    fn running_executables(&self) -> Vec<String> {
        self.executables.lock().unwrap().clone()
    }
}

#[derive(Clone, Debug)]
struct RecordedCall {
    #[allow(dead_code)]
    executable: PathBuf,
    arguments: Vec<String>,
    environment: BTreeMap<String, String>,
}

type LauncherCallback = Box<
    dyn Fn(&Path, &[String], &BTreeMap<String, String>) -> Option<ProcessRunResult> + Send + Sync,
>;

struct StubLauncher {
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    handler: LauncherCallback,
}

impl StubLauncher {
    fn new(handler: LauncherCallback) -> (Self, Arc<Mutex<Vec<RecordedCall>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                calls: Arc::clone(&calls),
                handler,
            },
            calls,
        )
    }
}

impl ProcessLaunching for StubLauncher {
    fn run(
        &self,
        executable: &Path,
        arguments: &[String],
        environment: &BTreeMap<String, String>,
        _timeout: Duration,
        _output_limit: usize,
    ) -> Option<ProcessRunResult> {
        self.calls.lock().unwrap().push(RecordedCall {
            executable: executable.to_path_buf(),
            arguments: arguments.to_vec(),
            environment: environment.clone(),
        });
        (self.handler)(executable, arguments, environment)
    }
}

fn create_fake_executable(dir: &Path, name: &str) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    let filename = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    let path = dir.join(filename);
    fs::write(&path, b"#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
    }
    path
}

fn make_sandbox(tmp: &TempDirGuard, env: HashMap<String, String>) -> Arc<dyn PlatformAdapter> {
    let home = tmp.root.join("home");
    let data = tmp.root.join("data");
    let trash = tmp.root.join("trash");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&trash).unwrap();
    let mut sb = SandboxPlatformAdapter::new(home).with_platform(PlatformKind::current());
    sb.environment_overrides = env;
    sb.mock_trash_directory = Some(trash);
    sb.custom_user_data_directory = Some(data);
    Arc::new(sb)
}

#[test]
fn dev_cache_catalog_resolves_env_overrides_verifies_custom_layouts_and_discovers_cargo_targets() {
    let tmp = TempDirGuard::new("catalog");
    let bin_dir = tmp.root.join("bin");
    create_fake_executable(&bin_dir, "pnpm");
    create_fake_executable(&bin_dir, "uv");

    // Set up custom env-overridden caches
    let custom_pip_ok = tmp.root.join("home/custom-pip-ok");
    let custom_pip_bad = tmp.root.join("home/custom-pip-bad");
    let custom_npm_ok = tmp.root.join("home/custom-npm-ok");
    let custom_yarn_berry = tmp.root.join("home/custom-yarn-berry");
    let custom_bun_ok = tmp.root.join("home/custom-bun-ok");
    let custom_cargo_home = tmp.root.join("home/custom-cargo");
    let pnpm_store = tmp.root.join("home/custom-pnpm-store");

    fs::create_dir_all(custom_pip_ok.join("http-v2")).unwrap();
    fs::write(custom_pip_ok.join("http-v2/entry.bin"), b"pip-wheel").unwrap();
    fs::create_dir_all(&custom_pip_bad).unwrap();
    fs::write(custom_pip_bad.join("random.txt"), b"not-a-pip-cache").unwrap();

    fs::create_dir_all(custom_npm_ok.join("_cacache/content-v2")).unwrap();
    fs::write(custom_npm_ok.join("_cacache/content-v2/sha512"), b"{}").unwrap();

    fs::create_dir_all(&custom_yarn_berry).unwrap();
    fs::write(
        custom_yarn_berry.join("lodash-npm-4.17.21-0123456789.zip"),
        b"PK\x03\x04",
    )
    .unwrap();

    fs::create_dir_all(custom_bun_ok.join("@types@20.0.0@@@1")).unwrap();
    fs::write(custom_bun_ok.join("@types@20.0.0@@@1/package.json"), b"{}").unwrap();

    fs::create_dir_all(custom_cargo_home.join("registry/cache")).unwrap();
    fs::write(
        custom_cargo_home.join("registry/CACHEDIR.TAG"),
        b"Signature: 8a477f597d28d172789f06886806bc55\n",
    )
    .unwrap();
    fs::write(custom_cargo_home.join("registry/cache/crate.crate"), b"crate").unwrap();
    fs::create_dir_all(&pnpm_store).unwrap();
    fs::write(pnpm_store.join("v3.bin"), b"pnpm").unwrap();

    let mut env = HashMap::new();
    env.insert("PIP_CACHE_DIR".to_string(), PlatformPath::file_system_path(&custom_pip_ok));
    env.insert("npm_config_cache".to_string(), PlatformPath::file_system_path(&custom_npm_ok));
    env.insert("YARN_CACHE_FOLDER".to_string(), PlatformPath::file_system_path(&custom_yarn_berry));
    env.insert("BUN_INSTALL_CACHE_DIR".to_string(), PlatformPath::file_system_path(&custom_bun_ok));
    env.insert("CARGO_HOME".to_string(), PlatformPath::file_system_path(&custom_cargo_home));
    let platform = make_sandbox(&tmp, env);

    let pnpm_store_str = PlatformPath::file_system_path(&pnpm_store);
    let (launcher, _calls) = StubLauncher::new(Box::new(move |_exe, args, _env| {
        if args == ["store", "path"] {
            Some(ProcessRunResult {
                exit_code: 0,
                standard_output: format!("{pnpm_store_str}\n"),
                standard_error: String::new(),
                timed_out: false,
            })
        } else {
            Some(ProcessRunResult {
                exit_code: 1,
                standard_output: String::new(),
                standard_error: "unexpected".to_string(),
                timed_out: false,
            })
        }
    }));
    let launcher_arc: Arc<dyn ProcessLaunching> = Arc::new(launcher);

    let candidates = DevCacheCatalog::resolve_global_candidates(
        &platform,
        &launcher_arc,
        Some(std::slice::from_ref(&bin_dir)),
    );

    let find = |id: &str| {
        candidates
            .iter()
            .find(|c| c.id == id)
            .unwrap_or_else(|| panic!("missing candidate {id}"))
    };

    assert_eq!(find("devcache:pnpm:store").cache_path, pnpm_store);
    assert_eq!(find("devcache:pnpm:store").action_kind, DevCacheActionKind::CliPrune);
    assert_eq!(find("devcache:pip:cache").cache_path, custom_pip_ok);
    assert!(find("devcache:pip:cache").raw_env_path.is_some());
    assert!(DevCacheCatalog::has_verified_custom_trash_layout(
        find("devcache:pip:cache"),
        platform.as_ref()
    ));

    // Invalid pip layout (no http/http-v2/wheels/selfcheck.json) must fail verification
    let mut bad_pip = find("devcache:pip:cache").clone();
    bad_pip.cache_path = custom_pip_bad.clone();
    assert!(!DevCacheCatalog::has_verified_custom_trash_layout(
        &bad_pip,
        platform.as_ref()
    ));

    assert!(DevCacheCatalog::has_verified_custom_trash_layout(
        find("devcache:npm:_cacache"),
        platform.as_ref()
    ));
    assert!(DevCacheCatalog::has_verified_custom_trash_layout(
        find("devcache:yarn:cache"),
        platform.as_ref()
    ));
    assert!(DevCacheCatalog::has_verified_custom_trash_layout(
        find("devcache:bun:cache"),
        platform.as_ref()
    ));
    assert!(DevCacheCatalog::has_verified_custom_trash_layout(
        find("devcache:cargo:registry-cache"),
        platform.as_ref()
    ));

    // Bounded BFS Cargo target discovery
    let repos = tmp.root.join("home/repos");
    // Valid project at depth 1 with CACHEDIR.TAG marker
    tmp.write("home/repos/app-a/Cargo.toml", b"[package]\nname=\"app-a\"\n");
    tmp.write(
        "home/repos/app-a/target/CACHEDIR.TAG",
        b"Signature: 8a477f597d28d172789f06886806bc55\n",
    );
    tmp.write("home/repos/app-a/target/debug/app.o", &[b'x'; 256]);

    // Missing marker (no CACHEDIR.TAG, no .rustc_info.json, no debug/.fingerprint) -> skipped
    tmp.write("home/repos/app-no-marker/Cargo.toml", b"[package]\nname=\"x\"\n");
    tmp.write("home/repos/app-no-marker/target/plain.txt", b"not cargo");

    // Inside skipped directory `node_modules` -> skipped
    tmp.write("home/repos/node_modules/pkg/Cargo.toml", b"[package]\nname=\"n\"\n");
    tmp.write("home/repos/node_modules/pkg/target/.rustc_info.json", b"{}");

    // Beyond max depth 4 (depth 5) -> skipped
    tmp.write("home/repos/d1/d2/d3/d4/d5/Cargo.toml", b"[package]\nname=\"deep\"\n");
    tmp.write("home/repos/d1/d2/d3/d4/d5/target/.rustc_info.json", b"{}");

    let discovered = DevCacheCatalog::discover_cargo_targets(&[repos], platform.as_ref());
    assert_eq!(discovered.len(), 1);
    assert_eq!(discovered[0].tool_id, DevCacheToolID::CargoTarget);
    assert_eq!(discovered[0].scope, DevCacheScope::ProjectBuild);
    assert_eq!(discovered[0].project_name.as_deref(), Some("app-a"));
}

#[test]
fn dev_cache_scanner_classifies_ready_empty_cli_unavailable_running_blocked_and_protected() {
    let tmp = TempDirGuard::new("scanner");
    let bin_dir = tmp.root.join("bin");
    // Only `uv` exists as executable; `pnpm` and `brew` do not -> `uv` ready
    create_fake_executable(&bin_dir, "uv");

    let uv_cache = tmp.root.join("home/uv-cache");
    let pip_bad = tmp.root.join("home/pip-bad");
    let npm_cache = tmp.root.join("home/npm-cache");
    let yarn_cache = tmp.root.join("home/yarn-cache");
    let bun_cache = tmp.root.join("home/bun-cache");

    fs::create_dir_all(&uv_cache).unwrap();
    fs::write(uv_cache.join("wheel.whl"), &[b'u'; 512]).unwrap();

    // Unverified custom pip layout -> protected(unverifiedCacheLayout)
    fs::create_dir_all(&pip_bad).unwrap();
    fs::write(pip_bad.join("notes.txt"), &[b'p'; 256]).unwrap();

    // Valid npm _cacache -> ready, except we'll mark `npm` as running -> runningBlocked
    fs::create_dir_all(npm_cache.join("_cacache/content-v2")).unwrap();
    fs::write(npm_cache.join("_cacache/content-v2/blob"), &[b'n'; 512]).unwrap();

    // Valid yarn cache -> excluded via ExcludedItemStore -> protected(excluded)
    fs::create_dir_all(&yarn_cache).unwrap();
    fs::write(
        yarn_cache.join("pkg-npm-1.0.0-abcdef0123.zip"),
        &[b'y'; 256],
    )
    .unwrap();

    // Valid bun cache -> ready
    fs::create_dir_all(bun_cache.join("pkg@1.0.0@@@1")).unwrap();
    fs::write(bun_cache.join("pkg@1.0.0@@@1/package.json"), &[b'b'; 384]).unwrap();

    // Cargo target inside protected project -> protected(projectProtected)
    let repos_dir = tmp.root.join("home/repos");
    let crate_dir = repos_dir.join("protected-crate");
    fs::create_dir_all(crate_dir.join("target")).unwrap();
    fs::write(crate_dir.join("Cargo.toml"), b"[package]\nname=\"p\"\n").unwrap();
    fs::write(crate_dir.join("target/.rustc_info.json"), b"{}").unwrap();
    fs::write(crate_dir.join("target/lib.rlib"), &[b'r'; 512]).unwrap();

    let mut env = HashMap::new();
    env.insert("UV_CACHE_DIR".to_string(), PlatformPath::file_system_path(&uv_cache));
    env.insert("PIP_CACHE_DIR".to_string(), PlatformPath::file_system_path(&pip_bad));
    env.insert("npm_config_cache".to_string(), PlatformPath::file_system_path(&npm_cache));
    env.insert("YARN_CACHE_FOLDER".to_string(), PlatformPath::file_system_path(&yarn_cache));
    env.insert("BUN_INSTALL_CACHE_DIR".to_string(), PlatformPath::file_system_path(&bun_cache));
    let platform = make_sandbox(&tmp, env);
    let safety_guard = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());

    let data_dir = platform.user_data_directory();
    let repo_roots = RepoRootStore::new(data_dir.join("repo-roots.json"), safety_guard.clone());
    repo_roots.add(&repos_dir, Some("Repos")).unwrap();

    let protection = ProjectProtectionStore::new(data_dir.join("protected-projects.json"));
    let mut protected_set = BTreeSet::new();
    protected_set.insert(PlatformPath::file_system_path(&crate_dir));
    protection.save(&protected_set).unwrap();

    let exclusions = ExcludedItemStore::new(
        data_dir.join("excluded-items.json"),
        Some(platform.paths_are_case_insensitive()),
    );
    exclusions
        .add(ExcludedItemRecord::new(
            &PlatformPath::file_system_path(&yarn_cache),
            "Yarn cache",
            "dev-cache",
            "Dev Cache",
            ScanCategory::Cache,
            true,
            FileTimestamp::from_secs(1_800_000_000),
            None,
            None,
        ))
        .unwrap();

    let lister = Arc::new(StubProcessLister::new(vec!["/usr/local/bin/npm".to_string()]));

    let (launcher, _) = StubLauncher::new(Box::new(|_, _, _| {
        Some(ProcessRunResult {
            exit_code: 1,
            standard_output: String::new(),
            standard_error: String::new(),
            timed_out: false,
        })
    }));

    let scanner = DevCacheScanner::new(
        Arc::clone(&platform),
        Some(safety_guard),
        None,
        Some(repo_roots),
        Some(protection),
        Some(exclusions),
        Some(lister),
        Some(Arc::new(launcher)),
        Some(vec![bin_dir]),
    );

    let scanned = scanner.scan(Some(FileTimestamp::from_secs(1_800_000_000)), &|| false);
    let by_id = |id: &str| {
        scanned
            .snapshot
            .items
            .iter()
            .find(|i| i.id == id)
            .unwrap_or_else(|| panic!("missing item {id}"))
    };

    assert_eq!(by_id("devcache:uv:cache").status, DevCacheItemStatus::Ready);
    assert_eq!(by_id("devcache:bun:cache").status, DevCacheItemStatus::Ready);
    assert_eq!(by_id("devcache:pip:cache").status, DevCacheItemStatus::Protected);
    assert_eq!(
        by_id("devcache:pip:cache").status_reason.as_deref(),
        Some("unverifiedCacheLayout")
    );
    assert_eq!(by_id("devcache:npm:_cacache").status, DevCacheItemStatus::RunningBlocked);
    assert_eq!(by_id("devcache:yarn:cache").status, DevCacheItemStatus::Protected);
    assert_eq!(by_id("devcache:yarn:cache").status_reason.as_deref(), Some("excluded"));

    let cargo_item = scanned
        .snapshot
        .items
        .iter()
        .find(|i| i.tool_id == DevCacheToolID::CargoTarget)
        .expect("cargo target item");
    assert_eq!(cargo_item.status, DevCacheItemStatus::Protected);
    assert_eq!(cargo_item.status_reason.as_deref(), Some("projectProtected"));

    // Fail-closed: corrupt protected-projects.json blocks cargo-target as projectProtected
    fs::write(data_dir.join("protected-projects.json"), b"{not-json").unwrap();
    let scanned_corrupt = scanner.scan(Some(FileTimestamp::from_secs(1_800_000_001)), &|| false);
    let cargo_corrupt = scanned_corrupt
        .snapshot
        .items
        .iter()
        .find(|i| i.tool_id == DevCacheToolID::CargoTarget)
        .expect("cargo target item under corrupt protection");
    assert_eq!(cargo_corrupt.status, DevCacheItemStatus::Protected);
    assert_eq!(
        cargo_corrupt.status_reason.as_deref(),
        Some("projectProtected")
    );
}

#[test]
fn dev_cache_cleaner_executes_trash_toctou_and_cli_prune_and_records_history() {
    let tmp = TempDirGuard::new("cleaner");
    let bin_dir = tmp.root.join("bin");
    create_fake_executable(&bin_dir, "uv");

    let uv_cache = tmp.root.join("home/uv-cache");
    let bun_cache = tmp.root.join("home/bun-cache");
    let npm_cache = tmp.root.join("home/npm-cache");
    fs::create_dir_all(&uv_cache).unwrap();
    fs::write(uv_cache.join("pkg.whl"), &[b'u'; 2048]).unwrap();

    fs::create_dir_all(bun_cache.join("mod@1.0.0@@@1")).unwrap();
    fs::write(bun_cache.join("mod@1.0.0@@@1/package.json"), &[b'b'; 1024]).unwrap();

    fs::create_dir_all(npm_cache.join("_cacache/content-v2")).unwrap();
    fs::write(npm_cache.join("_cacache/content-v2/entry"), &[b'n'; 512]).unwrap();

    let mut env = HashMap::new();
    env.insert("UV_CACHE_DIR".to_string(), PlatformPath::file_system_path(&uv_cache));
    env.insert("BUN_INSTALL_CACHE_DIR".to_string(), PlatformPath::file_system_path(&bun_cache));
    env.insert("npm_config_cache".to_string(), PlatformPath::file_system_path(&npm_cache));
    let platform = make_sandbox(&tmp, env);
    let safety_guard = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());
    let data_dir = platform.user_data_directory();
    let history = CleanupHistoryStore::new(data_dir.join("cleanup-history.json"));

    let uv_cache_for_prune = uv_cache.clone();
    let (launcher, calls) = StubLauncher::new(Box::new(move |_exe, args, _env| {
        if args == ["cache", "prune"] {
            let _ = fs::remove_file(uv_cache_for_prune.join("pkg.whl"));
            Some(ProcessRunResult {
                exit_code: 0,
                standard_output: "Removed 1 file\n".to_string(),
                standard_error: String::new(),
                timed_out: false,
            })
        } else {
            Some(ProcessRunResult {
                exit_code: 1,
                standard_output: String::new(),
                standard_error: "err".to_string(),
                timed_out: false,
            })
        }
    }));
    let launcher_arc: Arc<dyn ProcessLaunching> = Arc::new(launcher);
    let lister = Arc::new(StubProcessLister::new(Vec::new()));

    let scanner = DevCacheScanner::new(
        Arc::clone(&platform),
        Some(safety_guard.clone()),
        None,
        None,
        None,
        None,
        Some(Arc::clone(&lister) as Arc<dyn RunningProcessListing>),
        Some(Arc::clone(&launcher_arc)),
        Some(vec![bin_dir.clone()]),
    );
    let cleaner = DevCacheCleaner::new(
        Arc::clone(&platform),
        Some(scanner.clone()),
        Some(safety_guard),
        Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
        None,
        Some(Arc::clone(&launcher_arc)),
        Some(lister),
        None,
        None,
        Some(history.clone()),
        Some(vec![bin_dir]),
        Some(Duration::from_secs(5)),
        None,
    );

    let scanned = scanner.scan(None, &|| false);

    // Invalid ID rejected
    let invalid = cleaner.preview(&scanned, &["nonexistent:id".to_string()]);
    assert!(matches!(invalid, Err(DevCacheCleanerError::InvalidItemIDs(_))));

    // Preview `devcache:uv:cache` (cliPrune), `devcache:bun:cache` (trashDirectory), and `devcache:npm:_cacache` (trashDirectory)
    let preview = cleaner
        .preview(
            &scanned,
            &[
                "devcache:uv:cache".to_string(),
                "devcache:bun:cache".to_string(),
                "devcache:npm:_cacache".to_string(),
            ],
        )
        .unwrap();
    assert_eq!(preview.executable_items.len(), 3);
    assert!(preview.blocked_items.is_empty());
    assert_eq!(preview.trash_bytes, 1024 + 512);
    assert_eq!(preview.prune_total_bytes, 2048);

    // Mutate `npm:_cacache` after scan to trigger TOCTOU `snapshotStale`!
    std::thread::sleep(Duration::from_millis(20));
    fs::write(npm_cache.join("_cacache/content-v2/newer"), b"mutated").unwrap();

    let (exec, refreshed) = cleaner
        .execute(
            &scanned,
            &[
                "devcache:uv:cache".to_string(),
                "devcache:bun:cache".to_string(),
                "devcache:npm:_cacache".to_string(),
            ],
        )
        .unwrap();

    let res_of = |id: &str| {
        exec.results
            .iter()
            .find(|r| r.id == id)
            .unwrap_or_else(|| panic!("missing result {id}"))
    };
    assert_eq!(res_of("devcache:uv:cache").status, DevCacheExecuteStatus::Succeeded);
    assert_eq!(res_of("devcache:uv:cache").freed_bytes, 2048);
    assert_eq!(res_of("devcache:bun:cache").status, DevCacheExecuteStatus::Succeeded);
    assert_eq!(res_of("devcache:bun:cache").freed_bytes, 1024);
    assert!(!bun_cache.exists());

    assert_eq!(res_of("devcache:npm:_cacache").status, DevCacheExecuteStatus::Blocked);
    assert_eq!(
        res_of("devcache:npm:_cacache").status_reason.as_deref(),
        Some("snapshotStale")
    );
    assert!(npm_cache.join("_cacache").exists());

    // Verify `uv cache prune` was invoked with fixed argv & preserved `UV_CACHE_DIR`
    let recorded = calls.lock().unwrap();
    let uv_call = recorded
        .iter()
        .find(|c| c.arguments == ["cache", "prune"])
        .expect("uv cache prune call");
    assert_eq!(
        uv_call.environment.get("UV_CACHE_DIR").map(String::as_str),
        Some(PlatformPath::file_system_path(&uv_cache).as_str())
    );

    // Verify CleanupHistoryRecord was persisted with kind == Some(DevCache)
    let records = history.load();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].kind, Some(CleanupOperationKind::DevCache));
    assert_eq!(records[0].freed_bytes, 2048 + 1024);
    assert_eq!(records[0].trashed_count, 2);

    // Refreshed snapshot omits trashed `bun:cache` and reports empty `uv:cache` as Empty
    assert!(
        !refreshed
            .snapshot
            .items
            .iter()
            .any(|i| i.id == "devcache:bun:cache")
    );
    let refreshed_uv = refreshed
        .snapshot
        .items
        .iter()
        .find(|i| i.id == "devcache:uv:cache")
        .unwrap();
    assert_eq!(refreshed_uv.status, DevCacheItemStatus::Empty);
}
