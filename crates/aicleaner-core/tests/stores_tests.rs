use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use aicleaner_core::models::{
    CleanableItem, CleanupRecommendation, CleanupResult, ScanCategory, SessionGuardSummary,
    TrashedItemRecord,
};
use aicleaner_core::platform::{
    FileIdentity, FileKind, FileTimestamp, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::safety::SafetyGuard;
use aicleaner_core::storage::{
    AppearanceMode, CleanupHistoryAnalytics, CleanupHistoryRecord, CleanupHistoryStore,
    CleanupTrendMetricMode, CleanupTrendRange, ClientCleanupDelta, ClientPackStore,
    ClientPackValidation, CoreStorageError, CoreStorageIO, ExcludedItemMatcher, ExcludedItemRecord,
    ExcludedItemStore, LanguagePreference, PluginLocaleBundle, PluginStateFile, PluginStateRecord,
    PluginTrustTier, ProjectProtectionStore, RepoRootError, RepoRootStore, SettingsPatch,
    SettingsStore, SidecarSettings, ThemeId,
};
use aicleaner_core::utilities::{days_from_civil, parse_iso8601};

struct TestSandbox {
    root: PathBuf,
    home: PathBuf,
}

impl TestSandbox {
    fn new(prefix: &str) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let raw_root = std::env::temp_dir().join(format!("aicl-rust-stores-{prefix}-{pid}-{id}"));
        let _ = fs::remove_dir_all(&raw_root);
        fs::create_dir_all(&raw_root).expect("create sandbox root");
        let root = fs::canonicalize(&raw_root).unwrap_or(raw_root);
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
        fs::write(&p, vec![b'x'; bytes]).expect("write file");
        p
    }
}

impl Drop for TestSandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn make_item(
    dir: &Path,
    client_id: &str,
    client_name: &str,
    display_name: &str,
    category: ScanCategory,
    bytes: i64,
) -> CleanableItem {
    CleanableItem::new(
        client_id,
        client_name,
        format!("test-rule-{display_name}"),
        display_name,
        display_name,
        dir.join(display_name),
        category,
        Some(CleanupRecommendation::Recommended),
        "测试条目",
        bytes,
        1,
        FileTimestamp::now(),
        false,
    )
}

// MARK: - CoreStorageIO

#[test]
fn core_storage_io_quarantines_corrupt_json_and_preserves_when_disabled() {
    let sandbox = TestSandbox::new("storage-io");
    let corrupt_path = sandbox.root.join("data.json");
    fs::write(&corrupt_path, b"{not valid json").expect("write corrupt");

    // 1. Fail-closed without quarantine leaves original file untouched
    let err = CoreStorageIO::read_json::<Vec<String>>(&corrupt_path, false).unwrap_err();
    match err {
        CoreStorageError::CorruptFile { backup_path, .. } => assert!(backup_path.is_none()),
        other => panic!("expected CorruptFile, got {other:?}"),
    }
    assert!(corrupt_path.exists());

    // 2. Quarantine moves corrupt file to *.corrupt-*.json backup
    let err = CoreStorageIO::read_json::<Vec<String>>(&corrupt_path, true).unwrap_err();
    match err {
        CoreStorageError::CorruptFile { backup_path, .. } => {
            let backup = backup_path.expect("backup created");
            assert!(Path::new(&backup).exists());
            assert_eq!(fs::read(&backup).unwrap(), b"{not valid json");
        }
        other => panic!("expected CorruptFile, got {other:?}"),
    }
    assert!(!corrupt_path.exists());
}

// MARK: - SettingsStore

#[test]
fn settings_store_lenient_decoding_updates_and_swift_compatibility() {
    let sandbox = TestSandbox::new("settings");
    let store = SettingsStore::new(&sandbox.root);

    // Missing file defaults to system appearance, default theme, system language
    let defaults = store.load().expect("load defaults");
    assert_eq!(defaults, SidecarSettings::default());

    // Legacy Swift settings.json with unknown future fields / unknown themeId & language
    let legacy_json = r#"{
        "appearanceMode": "dark",
        "themeId": "future-neon",
        "language": "fr-FR",
        "disabledBuiltInClientIds": ["cursor", "INVALID_UPPER", "con", "claude-code", "cursor"],
        "unknownFutureFlag": true
    }"#;
    fs::write(store.path(), legacy_json).expect("write legacy");

    let loaded = store.load().expect("lenient decode");
    assert_eq!(loaded.appearance_mode, AppearanceMode::Dark);
    assert_eq!(loaded.theme_id, ThemeId::Default);
    assert_eq!(loaded.language, LanguagePreference::System);
    assert_eq!(loaded.disabled_built_in_client_ids, vec!["claude-code", "cursor"]);

    // Partial update & toggle built-in client
    let updated = store
        .update(SettingsPatch {
            theme_id: Some(ThemeId::Kiroween),
            seasonal_prompt_year: Some(2026),
            language: Some(LanguagePreference::Ja),
            ..Default::default()
        })
        .expect("update");
    assert_eq!(updated.theme_id, ThemeId::Kiroween);
    assert_eq!(updated.seasonal_prompt_year, Some(2026));
    assert_eq!(updated.language, LanguagePreference::Ja);

    let toggled = store
        .set_built_in_client_enabled("cursor", true)
        .expect("enable cursor");
    assert_eq!(toggled.disabled_built_in_client_ids, vec!["claude-code"]);

    // When disabled list becomes empty, key is omitted from JSON (matching Swift encode)
    let cleared = store
        .set_built_in_client_enabled("claude-code", true)
        .expect("enable claude-code");
    assert!(cleared.disabled_built_in_client_ids.is_empty());
    let raw: serde_json::Value =
        serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
    assert!(raw.get("disabledBuiltInClientIds").is_none());
    assert_eq!(raw["language"], "ja");
    assert_eq!(raw["themeId"], "kiroween");
}

// MARK: - CleanupHistoryStore & Analytics

#[test]
fn cleanup_history_reads_legacy_swift_json_and_persists_crud() {
    let sandbox = TestSandbox::new("history");
    let store = CleanupHistoryStore::new(sandbox.root.join("cleanup-history.json"));
    assert!(store.load().is_empty());

    // Empty CleanupResult must not write a record
    let empty_result = CleanupResult {
        trashed_items: vec![],
        skipped_protected_items: vec![],
        failed_items: vec![],
        freed_bytes: 0,
        completed_at: FileTimestamp::now(),
        session_guard: SessionGuardSummary::default(),
    };
    assert!(store.record(&empty_result, None, None).unwrap().is_none());
    assert!(store.load().is_empty());

    // Legacy Swift JSON fixture (exact format from TrashCleanerTests.swift)
    let legacy_json = r#"[{
        "id": "6903AE1A-F1B5-45DA-921E-8AB20E120DEB",
        "timestamp": "2026-04-01T12:00:00Z",
        "freedBytes": 500,
        "trashedCount": 1,
        "clientBreakdown": [],
        "categoryBreakdown": [],
        "sampleItemNames": ["legacy.tmp"],
        "kind": "unknownFutureKind"
    }]"#;
    fs::write(store.storage_path(), legacy_json).expect("write legacy");
    let loaded_legacy = store.load_checked().expect("load legacy");
    assert_eq!(loaded_legacy.len(), 1);
    assert_eq!(loaded_legacy[0].id, "6903AE1A-F1B5-45DA-921E-8AB20E120DEB");
    assert_eq!(loaded_legacy[0].freed_bytes, 500);
    assert_eq!(loaded_legacy[0].kind, None);

    // Record new 2-client result
    let cursor_item = make_item(
        &sandbox.home,
        "cursor",
        "Cursor",
        "应用网络缓存 (Cache)",
        ScanCategory::Cache,
        300_000_000,
    );
    let wb_item = make_item(
        &sandbox.home,
        "workbuddy",
        "WorkBuddy",
        "执行追踪记录 (traces)",
        ScanCategory::Logs,
        120_000_000,
    );
    let t1 = parse_iso8601("2026-04-10T12:00:00Z").unwrap();
    let result = CleanupResult {
        trashed_items: vec![
            TrashedItemRecord::new(cursor_item, None, None),
            TrashedItemRecord::new(wb_item, None, None),
        ],
        skipped_protected_items: vec![],
        failed_items: vec![],
        freed_bytes: 420_000_000,
        completed_at: t1,
        session_guard: SessionGuardSummary::default(),
    };
    let saved = store
        .record(&result, Some(t1), None)
        .expect("record")
        .expect("some record");
    assert_eq!(saved.freed_bytes, 420_000_000);
    assert_eq!(saved.trashed_count, 2);
    assert_eq!(saved.client_breakdown[0].client_id, "cursor");
    assert_eq!(
        saved.sample_item_names,
        vec!["应用网络缓存 (Cache)", "执行追踪记录 (traces)"]
    );

    // Reload, delete, clearAll
    assert_eq!(store.load().len(), 2);
    store.delete(&saved.id).expect("delete");
    assert_eq!(store.load().len(), 1);
    store.clear_all().expect("clear");
    assert!(store.load().is_empty());
}

#[test]
fn cleanup_history_analytics_preserves_pre_window_baseline_and_shares() {
    let tz_utc8: i64 = 8 * 3600;
    // 2026-11-24 15:00+08:00
    let now_secs = days_from_civil(2026, 11, 24) * 86_400 + 15 * 3600 - tz_utc8;
    let now = FileTimestamp::from_secs(now_secs);
    let day_minus_20 = FileTimestamp::from_secs(now_secs - 20 * 86_400);
    let day_minus_3 = FileTimestamp::from_secs(now_secs - 3 * 86_400);

    let r_old = CleanupHistoryRecord::new(
        day_minus_20,
        2_000_000_000,
        10,
        vec![ClientCleanupDelta {
            client_id: "cursor".into(),
            client_name: "Cursor".into(),
            freed_bytes: 2_000_000_000,
            item_count: 10,
        }],
        vec![],
        vec![],
        None,
        None,
    );
    let r_recent1 = CleanupHistoryRecord::new(
        day_minus_3,
        300_000_000,
        4,
        vec![ClientCleanupDelta {
            client_id: "workbuddy".into(),
            client_name: "WorkBuddy".into(),
            freed_bytes: 300_000_000,
            item_count: 4,
        }],
        vec![],
        vec![],
        None,
        None,
    );
    let r_recent2 = CleanupHistoryRecord::new(
        now,
        700_000_000,
        6,
        vec![
            ClientCleanupDelta {
                client_id: "cursor".into(),
                client_name: "Cursor".into(),
                freed_bytes: 500_000_000,
                item_count: 4,
            },
            ClientCleanupDelta {
                client_id: "workbuddy".into(),
                client_name: "WorkBuddy".into(),
                freed_bytes: 200_000_000,
                item_count: 2,
            },
        ],
        vec![],
        vec![],
        None,
        None,
    );

    let summary7 = CleanupHistoryAnalytics::summarize(
        &[r_old.clone(), r_recent1.clone(), r_recent2.clone()],
        CleanupTrendRange::Days7,
        now,
        tz_utc8,
    );
    assert_eq!(summary7.total_freed_bytes, 3_000_000_000);
    assert_eq!(summary7.range_freed_bytes, 1_000_000_000);
    assert_eq!(summary7.total_runs, 3);
    assert_eq!(summary7.range_runs, 2);
    assert_eq!(summary7.largest_single_run_bytes, 2_000_000_000);
    assert_eq!(summary7.average_per_run_bytes, 1_000_000_000);
    assert_eq!(summary7.points.len(), 7);
    assert_eq!(summary7.points[0].cumulative_freed_bytes, 2_000_000_000);
    assert_eq!(summary7.points[0].daily_freed_bytes, 0);
    let last = summary7.points.last().unwrap();
    assert_eq!(CleanupTrendMetricMode::Daily.bytes(last), 700_000_000);
    assert_eq!(
        CleanupTrendMetricMode::Cumulative.bytes(last),
        3_000_000_000
    );
    assert_eq!(summary7.top_clients.len(), 2);
    let total_share: f64 = summary7.top_clients.iter().map(|c| c.share).sum();
    assert!((total_share - 1.0).abs() < 0.001);
    assert_eq!(summary7.recent_records, vec![r_recent2.clone(), r_recent1.clone()]);

    let summary_all = CleanupHistoryAnalytics::summarize(
        &[r_old, r_recent1, r_recent2],
        CleanupTrendRange::AllTime,
        now,
        tz_utc8,
    );
    assert_eq!(summary_all.points.len(), 21);
    assert_eq!(summary_all.points[0].daily_freed_bytes, 2_000_000_000);
    assert_eq!(
        summary_all.points.last().unwrap().cumulative_freed_bytes,
        3_000_000_000
    );
    assert_eq!(summary_all.top_clients[0].client_id, "cursor");
    assert_eq!(summary_all.top_clients[0].total_freed_bytes, 2_500_000_000);

    // Empty history produces clean zero baseline
    let empty = CleanupHistoryAnalytics::summarize(&[], CleanupTrendRange::Days7, now, 0);
    assert!(empty.is_empty());
    assert_eq!(empty.points.len(), 7);
    assert!(empty
        .points
        .iter()
        .all(|p| p.daily_freed_bytes == 0 && p.cumulative_freed_bytes == 0));
}

// MARK: - ExcludedItemStore & Matcher

#[test]
fn excluded_item_store_persistence_dedup_and_matcher_boundaries() {
    let sandbox = TestSandbox::new("exclusions");
    let log_path = sandbox.create_file(".claude/debug/session.log", 2_048);
    let storage_path = sandbox.root.join("config/excluded-items.json");

    let store_a = ExcludedItemStore::new(storage_path.clone(), None);
    assert!(store_a.load().is_empty());

    let t1 = FileTimestamp::from_secs(1_760_000_000);
    let t2 = FileTimestamp::from_secs(1_760_001_200);

    let item = CleanableItem::new(
        "claude-code",
        "Claude Code",
        "claude-debug",
        "session.log",
        "session.log",
        log_path.clone(),
        ScanCategory::Logs,
        None,
        "调试日志",
        2_048,
        1,
        t1,
        false,
    );
    let after_first = store_a.exclude(&item, t1).expect("exclude");
    assert_eq!(after_first.len(), 1);
    assert_eq!(
        after_first[0].normalized_path,
        ExcludedItemMatcher::normalize_path(&PlatformPath::file_system_path(&log_path))
    );

    // Idempotent dedup with trailing slash and `/./`
    assert_eq!(store_a.exclude(&item, t2).unwrap().len(), 1);
    let trailing = ExcludedItemRecord::new(
        &format!("{}/", PlatformPath::file_system_path(&log_path)),
        "duplicate",
        "claude-code",
        "Claude Code",
        ScanCategory::Logs,
        false,
        t2,
        None,
        None,
    );
    assert_eq!(store_a.add(trailing).unwrap().len(), 1);

    // Session item preserves readable session_title
    let session_path = sandbox.create_file(".claude/projects/-Users-demo-app/abc12345.jsonl", 1_024);
    let mut session_item = CleanableItem::new(
        "claude-code",
        "Claude Code",
        "claude-project-sessions",
        "app · 原始首条提问",
        "abc12345.jsonl",
        session_path,
        ScanCategory::Sessions,
        Some(CleanupRecommendation::ReviewSuggested),
        "聊天会话",
        1_024,
        1,
        t1,
        false,
    );
    session_item.session_title = Some("发布前回归排查会话".into());
    session_item.session_project_name = Some("app".into());
    assert_eq!(store_a.exclude(&session_item, t2).unwrap().len(), 2);

    // Cross-instance reload sorted newest-first
    let store_b = ExcludedItemStore::new(storage_path.clone(), None);
    let reloaded = store_b.load();
    assert_eq!(reloaded.len(), 2);
    assert_eq!(reloaded[0].display_name, "发布前回归排查会话");
    assert_eq!(reloaded[0].session_project_name.as_deref(), Some("app"));
    assert_eq!(reloaded[1].display_name, "session.log");

    assert_eq!(store_b.remove_by_id(&reloaded[0].id).unwrap().len(), 1);
    assert_eq!(store_b.remove_all().unwrap().len(), 0);

    // Matcher enforces directory & sibling boundaries and blocks ancestor dir cleanup
    let dir_path = sandbox.create_dir("work/cache-dir");
    let nested = sandbox.create_file("work/cache-dir/sub/a.log", 128);
    let sibling_dir = sandbox.create_dir("work/cache-dir2");
    let sibling_file = sandbox.create_file("work/cache-dir.jsonl", 128);

    let matcher = ExcludedItemMatcher::from_paths(
        &[format!("{}/", PlatformPath::file_system_path(&dir_path))],
        None,
    );
    assert!(matcher.is_excluded_path(&dir_path));
    assert!(matcher.is_excluded_path(&nested));
    assert!(!matcher.is_excluded_path(&sibling_dir));
    assert!(!matcher.is_excluded_path(&sibling_file));
    assert!(matcher.blocks_cleanup(dir_path.parent().unwrap(), true));
    assert!(!matcher.blocks_cleanup(dir_path.parent().unwrap(), false));
}

// MARK: - ProjectProtectionStore

#[test]
fn project_protection_store_is_fail_closed_and_unions_spaces() {
    let sandbox = TestSandbox::new("proj-prot");
    let store = ProjectProtectionStore::new(sandbox.root.join("protected-projects.json"));

    assert!(store.load().unwrap().is_empty());
    assert!(store.load_project_spaces().unwrap().is_empty());

    let mut projects = BTreeSet::new();
    projects.insert("/work/app-a".to_string());
    store.save(&projects).expect("save projects");

    let mut spaces = BTreeMap::new();
    let mut set = BTreeSet::new();
    set.insert("/work/app-b".to_string());
    spaces.insert("space-1".to_string(), set);
    store.save_project_spaces(&spaces).expect("save spaces");

    let all = store.load_uninstall_protected_paths().expect("union");
    assert!(all.contains("/work/app-a"));
    assert!(all.contains("/work/app-b"));

    // Corrupt main file fails closed WITHOUT quarantining/removing the file
    fs::write(store.storage_path(), b"{corrupt").expect("corrupt");
    assert!(store.load().is_err());
    assert!(store.storage_path().exists());

    // Relative path in spaces.json rejected fail-closed
    fs::write(
        store.project_spaces_path(),
        r#"{"bad":["relative/path"]}"#,
    )
    .expect("bad spaces");
    assert!(store.load_project_spaces().is_err());
}

// MARK: - RepoRootStore

#[test]
fn repo_root_store_validates_adds_deduplicates_and_removes() {
    let sandbox = TestSandbox::new("repo-roots");
    let guard = SafetyGuard::for_home(sandbox.home.clone());
    let store = RepoRootStore::new(sandbox.root.join("repo-roots.json"), guard);

    let ws = sandbox.create_dir("workspace/my-project");
    let file = sandbox.create_file("workspace/readme.md", 8);

    assert!(store.validate(&ws).is_allowed());
    assert!(!store.validate(&file).is_allowed());
    assert!(!store.validate(&sandbox.home.join("missing")).is_allowed());
    assert!(!store.validate(&sandbox.home).is_allowed());

    let added = store.add(&ws, Some("  My Repo  ")).expect("add");
    assert_eq!(added.display_name, "My Repo");
    assert_eq!(store.load().len(), 1);

    // Duplicate rejected
    assert!(matches!(
        store.add(&ws, None),
        Err(RepoRootError::DuplicatePath(_))
    ));
    assert!(!store.validate(&ws).is_allowed());

    // Remove
    let remaining = store.remove(&added.id).expect("remove");
    assert!(remaining.is_empty());
}

// MARK: - ClientPackValidation & ClientPackStore (1:1 port of ClientPackStoreTests)

#[test]
fn client_pack_validation_rules() {
    assert!(ClientPackValidation::is_valid_plugin_id("ab"));
    assert!(ClientPackValidation::is_valid_plugin_id("0-"));
    assert!(ClientPackValidation::is_valid_plugin_id("my-ai-client"));
    assert!(ClientPackValidation::is_valid_plugin_id(&format!("a{}", "b".repeat(38))));

    assert!(!ClientPackValidation::is_valid_plugin_id(""));
    assert!(!ClientPackValidation::is_valid_plugin_id("a"));
    assert!(!ClientPackValidation::is_valid_plugin_id(&format!("a{}", "b".repeat(39))));
    assert!(!ClientPackValidation::is_valid_plugin_id("-abc"));
    assert!(!ClientPackValidation::is_valid_plugin_id("MyClient"));
    assert!(!ClientPackValidation::is_valid_plugin_id("my_client"));
    assert!(!ClientPackValidation::is_valid_plugin_id("../evil"));
    assert!(!ClientPackValidation::is_valid_plugin_id("con"));
    assert!(!ClientPackValidation::is_valid_plugin_id("com9"));
    assert!(!ClientPackValidation::is_valid_plugin_id("lpt1"));

    assert!(ClientPackValidation::is_valid_hex_color("#5B6CFF"));
    assert!(!ClientPackValidation::is_valid_hex_color("#FFF"));
    assert!(!ClientPackValidation::is_valid_hex_color("#12345G"));

    let png = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00];
    assert!(ClientPackValidation::is_valid_png(&png));
    assert!(!ClientPackValidation::is_valid_png(&png[..7]));
    assert!(!ClientPackValidation::is_valid_png(b"<svg></svg>"));
}

#[test]
fn client_pack_store_state_persistence_lenient_decoding_and_whitelisted_reads() {
    let sandbox = TestSandbox::new("client-pack-store");
    let plugins_root = sandbox.create_dir("plugins");
    let platform = Arc::new(SandboxPlatformAdapter::new(sandbox.home.clone()));
    let store = ClientPackStore::new(platform.clone(), Some(plugins_root.clone()));

    // Missing & corrupt state default to empty v1
    assert_eq!(store.load_state(), PluginStateFile::default());
    fs::write(store.state_file_path(), b"{corrupt").expect("write corrupt");
    assert_eq!(store.load_state(), PluginStateFile::default());

    // Lenient decoding of unknown fields & future trustTier
    let raw_state = r#"{
        "schemaVersion": 1,
        "futureTopLevelKey": "ignored",
        "plugins": {
            "official-pack": {
                "enabled": true,
                "trustTier": "officialRegistry",
                "manifestSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                "installedAt": "2026-12-01T00:00:00Z",
                "extraField": 42
            },
            "future-tier-pack": {
                "trustTier": "signedEnterprise"
            }
        }
    }"#;
    fs::write(store.state_file_path(), raw_state).expect("write state");
    let loaded = store.load_state();
    assert_eq!(loaded.schema_version, 1);
    assert_eq!(
        loaded.plugins.get("official-pack"),
        Some(&PluginStateRecord {
            enabled: true,
            trust_tier: PluginTrustTier::OfficialRegistry,
            manifest_sha256: Some(
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into()
            ),
            installed_at: Some("2026-12-01T00:00:00Z".into()),
        })
    );
    assert_eq!(
        loaded.plugins.get("future-tier-pack"),
        Some(&PluginStateRecord::default())
    );

    // set_enabled preserves metadata & persists atomically
    let updated = store
        .set_enabled("official-pack", false)
        .expect("disable official-pack");
    assert!(!updated.plugins["official-pack"].enabled);
    assert_eq!(
        updated.plugins["official-pack"].trust_tier,
        PluginTrustTier::OfficialRegistry
    );
    let with_beta = store.set_enabled("beta", false).expect("add beta");
    assert_eq!(with_beta, store.load_state());

    // installed_plugin_directories sorted, skips files and symlinks
    sandbox.create_dir("plugins/installed/zeta-pack");
    let alpha_pack = sandbox.create_dir("plugins/installed/alpha-pack");
    sandbox.create_file("plugins/installed/stray.txt", 8);
    #[cfg(unix)]
    {
        let outside = sandbox.create_dir("outside-pack");
        std::os::unix::fs::symlink(&outside, plugins_root.join("installed/linked-pack"))
            .expect("symlink");
    }
    let dir_names: Vec<String> = store
        .installed_plugin_directories()
        .iter()
        .map(|p| PlatformPath::last_path_component(&PlatformPath::normalize_path(p)))
        .collect();
    assert_eq!(dir_names, vec!["alpha-pack", "zeta-pack"]);

    // Whitelisted file reads
    let manifest_bytes = b"{\"id\":\"alpha-pack\"}";
    fs::write(alpha_pack.join("manifest.json"), manifest_bytes).expect("manifest");
    fs::create_dir_all(alpha_pack.join("i18n")).expect("i18n");
    fs::write(alpha_pack.join("i18n/en.json"), b"{\"name\":\"Alpha\"}").expect("en");
    fs::write(alpha_pack.join("logo.png"), b"").expect("empty logo");
    fs::write(alpha_pack.join("evil.json"), b"nope").expect("evil");

    assert_eq!(
        store.read_whitelisted_file(&alpha_pack, "manifest.json", manifest_bytes.len()),
        Some(manifest_bytes.to_vec())
    );
    assert_eq!(
        store.read_whitelisted_file(&alpha_pack, "manifest.json", manifest_bytes.len() - 1),
        None
    );
    assert_eq!(
        store.read_whitelisted_file(&alpha_pack, "i18n/en.json", ClientPackValidation::MAX_ASSET_BYTES),
        Some(b"{\"name\":\"Alpha\"}".to_vec())
    );
    assert_eq!(
        store.read_whitelisted_file(&alpha_pack, "logo.png", 16),
        Some(Vec::new())
    );
    assert_eq!(store.read_whitelisted_file(&alpha_pack, "evil.json", 1024), None);
    assert_eq!(store.read_whitelisted_file(&alpha_pack, "../secret.json", 1024), None);

    #[cfg(unix)]
    {
        let secret = sandbox.create_file("secret-outside.png", 32);
        std::os::unix::fs::symlink(&secret, alpha_pack.join("logo-light.png")).expect("sym");
        assert_eq!(
            store.read_whitelisted_file(
                &alpha_pack,
                "logo-light.png",
                ClientPackValidation::MAX_ASSET_BYTES
            ),
            None
        );
    }

    // Lenient PluginLocaleBundle decoding
    let bundle: PluginLocaleBundle =
        serde_json::from_str(r#"{"name":"My Pack","unknown":123}"#).expect("bundle");
    assert_eq!(bundle.name.as_deref(), Some("My Pack"));
    assert!(bundle.rules.is_empty());
    assert!(bundle.install_entries.is_empty());

    // Reparse point directories & files skipped
    let normal_pack = sandbox.create_dir("plugins/installed/normal-pack");
    let _junction_pack = sandbox.create_dir("plugins/installed/junction-pack");
    let normal_manifest = normal_pack.join("manifest.json");
    fs::write(&normal_manifest, b"{\"id\":\"normal-pack\"}").expect("manifest");
    let normal_manifest_norm = PlatformPath::normalize_path(&normal_manifest);

    let mut reparse_adapter = SandboxPlatformAdapter::new(sandbox.home.clone());
    reparse_adapter.identity_override = Some(Arc::new(move |path: &Path| {
        if path.file_name().and_then(|n| n.to_str()) == Some("junction-pack") {
            return Ok(Some(FileIdentity {
                kind: FileKind::ReparsePoint { tag: 0xA000_0003 },
                owner: None,
                volume_id: 1,
                file_id: 1,
                file_id_high: 0,
                size: 0,
                modified_timestamp: FileTimestamp::now(),
                changed_timestamp: None,
                created_timestamp: None,
                is_hidden_or_system: false,
                link_count: None,
            }));
        }
        if PlatformPath::normalize_path(path) == normal_manifest_norm {
            return Ok(Some(FileIdentity {
                kind: FileKind::ReparsePoint { tag: 0xA000_000C },
                owner: None,
                volume_id: 1,
                file_id: 2,
                file_id_high: 0,
                size: 16,
                modified_timestamp: FileTimestamp::now(),
                changed_timestamp: None,
                created_timestamp: None,
                is_hidden_or_system: false,
                link_count: None,
            }));
        }
        Ok(None)
    }));
    let reparse_store = ClientPackStore::new(Arc::new(reparse_adapter), Some(plugins_root));
    let names: Vec<String> = reparse_store
        .installed_plugin_directories()
        .iter()
        .map(|p| PlatformPath::last_path_component(&PlatformPath::normalize_path(p)))
        .collect();
    assert!(!names.contains(&"junction-pack".to_string()));
    assert!(names.contains(&"normal-pack".to_string()));
    assert_eq!(
        reparse_store.read_whitelisted_file(&normal_pack, "manifest.json", 1024),
        None
    );
}

#[cfg(unix)]
#[test]
fn core_storage_io_fails_closed_on_dangling_symlink() {
    let sandbox = TestSandbox::new("dangling-storage-io");
    let link_path = sandbox.home.join("protected-projects.json");
    std::os::unix::fs::symlink(sandbox.home.join("nonexistent-target.json"), &link_path)
        .expect("create dangling symlink");

    let res: Result<Option<Vec<String>>, _> = CoreStorageIO::read_json(&link_path, false);
    assert!(
        res.is_err(),
        "dangling symlink at store path must fail closed instead of Ok(None)"
    );
}
