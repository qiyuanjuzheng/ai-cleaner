use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use aicleaner_core::models::{
    CleanableItem, CleanupRecommendation, RuleSafetyProfile, ScanCategory, SessionProjectEvidence,
};
use aicleaner_core::platform::{
    FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::rules::{AIClientProfile, BuiltInCatalog, ProfileKind};
use aicleaner_core::scan::{
    ClientScanSummary, ProjectLocationMatcher, ProjectSessionCatalog, ProjectSpaceID,
    ProjectSpaceIndex, ProjectSpaceItemKind, ProjectSpaceKind, ProjectSpaceProtectionState,
    ProjectSpaceResolution, ScanItemProjectBuckets, ScanReport, SessionProjectID,
};
use aicleaner_core::storage::ExcludedItemRecord;
use aicleaner_core::utilities::generate_uuid_v4;

fn make_sandbox() -> (PathBuf, Arc<SandboxPlatformAdapter>) {
    let root = std::env::temp_dir().join(format!("aicleaner-proj-test-{}", generate_uuid_v4()));
    let home = root.join("home");
    let data = root.join("data");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    let mut adapter = SandboxPlatformAdapter::new(home);
    adapter.custom_user_data_directory = Some(data);
    (root, Arc::new(adapter))
}

fn make_item(
    home: &std::path::Path,
    rel: &str,
    client_id: &str,
    category: ScanCategory,
    recommendation: CleanupRecommendation,
    bytes: i64,
    is_dir: bool,
) -> CleanableItem {
    let path = home.join(rel);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(rel)
        .to_string();
    CleanableItem::new(
        client_id,
        client_id,
        "rule",
        file_name.clone(),
        file_name,
        path,
        category,
        Some(recommendation),
        "",
        bytes,
        1,
        FileTimestamp::new(1_700_000_000, 0),
        is_dir,
    )
}

fn dummy_profile(id: &str) -> AIClientProfile {
    AIClientProfile {
        id: id.to_string(),
        name: id.to_string(),
        symbol_name: "sparkles".to_string(),
        accent_token: id.to_string(),
        description: String::new(),
        protected_summary: String::new(),
        rules: Vec::new(),
        temp_signatures: Vec::new(),
        kind: ProfileKind::BuiltInClient,
        repo_worktree_paths: Vec::new(),
        project_space_hints: Vec::new(),
        temp_lock_markers: Vec::new(),
        session_index_adapter: None,
    }
}

#[test]
fn session_project_id_formats_regular_workdir_issue_and_date_bucket_names() {
    assert_eq!(SessionProjectID::Unidentified.name(), "未识别项目");
    assert_eq!(
        SessionProjectID::Workspace("/work/products/demo".to_string()).name(),
        "demo"
    );
    assert_eq!(
        SessionProjectID::Workspace(
            "/Users/dev/multica_workspaces/ai-cleaner-e6d4d93c2628/aicl-23-e58b0856110a/workdir"
                .to_string()
        )
        .name(),
        "ai-cleaner · AICL-23"
    );
    assert_eq!(
        SessionProjectID::Workspace("/Users/dev/Documents/Codex/2026-12-01/new-chat".to_string())
            .name(),
        "2026-12-01 · new-chat"
    );
    assert!(SessionProjectID::is_date_bucket_directory_name("2026-12-01"));
    assert!(!SessionProjectID::is_date_bucket_directory_name("2026-12-1"));
    assert_eq!(
        SessionProjectID::format_task_label("aicl-23-e58b0856110a"),
        "AICL-23"
    );
    assert_eq!(
        SessionProjectID::clean_workspace_project_slug("ai-cleaner-e6d4d93c2628"),
        Some("ai-cleaner".to_string())
    );
    assert_eq!(SessionProjectID::clean_workspace_project_slug(".hidden"), None);
}

#[test]
fn project_session_catalog_resolves_exact_artifacts_conflicts_and_protection() {
    let (root, adapter) = make_sandbox();
    let home_buf = adapter.home_directory();
    let home = home_buf.as_path();

    let mut s1 = make_item(
        home,
        ".claude/projects/demo/11111111-1111-4111-8111-111111111111.jsonl",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::ReviewSuggested,
        100,
        false,
    );
    s1.exact_session_id = Some("11111111-1111-4111-8111-111111111111".to_string());
    s1.project_evidence = Some(SessionProjectEvidence::Reported("/work/demo".to_string()));

    let mut artifact1 = make_item(
        home,
        ".claude/file-history/11111111-1111-4111-8111-111111111111",
        "claude-code",
        ScanCategory::Cache,
        CleanupRecommendation::Recommended,
        50,
        true,
    );
    artifact1.exact_session_id = Some("11111111-1111-4111-8111-111111111111".to_string());
    artifact1.is_session_artifact = true;

    let mut conflict_s = make_item(
        home,
        ".claude/projects/demo/22222222-2222-4222-8222-222222222222.jsonl",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::ReviewSuggested,
        80,
        false,
    );
    conflict_s.exact_session_id = Some("22222222-2222-4222-8222-222222222222".to_string());
    conflict_s.project_evidence = Some(SessionProjectEvidence::Reported("/work/demo".to_string()));

    let mut conflict_art = make_item(
        home,
        ".claude/file-history/22222222-2222-4222-8222-222222222222",
        "claude-code",
        ScanCategory::Cache,
        CleanupRecommendation::Recommended,
        30,
        true,
    );
    conflict_art.exact_session_id = Some("22222222-2222-4222-8222-222222222222".to_string());
    conflict_art.project_evidence = Some(SessionProjectEvidence::ExactIndex("/work/other".to_string()));
    conflict_art.is_session_artifact = true;

    let all = vec![s1.clone(), artifact1.clone(), conflict_s.clone(), conflict_art.clone()];
    let catalog = ProjectSessionCatalog::from_items(&all);

    assert_eq!(
        catalog.project_id_for(&s1),
        SessionProjectID::Workspace("/work/demo".to_string())
    );
    assert_eq!(
        catalog.project_id_for(&artifact1),
        SessionProjectID::Workspace("/work/demo".to_string())
    );
    assert_eq!(catalog.artifacts_for(&s1).len(), 1);
    assert_eq!(catalog.artifacts_for(&s1)[0].id, artifact1.id);

    // Conflicting evidence degrades both session and artifact to Unidentified.
    assert_eq!(catalog.project_id_for(&conflict_s), SessionProjectID::Unidentified);
    assert_eq!(catalog.project_id_for(&conflict_art), SessionProjectID::Unidentified);
    assert!(catalog.artifacts_for(&conflict_s).is_empty());

    // Unidentified project sorts last.
    assert_eq!(catalog.projects.len(), 2);
    assert_eq!(
        catalog.projects[0].id,
        SessionProjectID::Workspace("/work/demo".to_string())
    );
    assert_eq!(catalog.projects[1].id, SessionProjectID::Unidentified);

    // Protection blocks the session, its artifact, and any ancestor directory (`.claude/file-history`).
    let protected_set: HashSet<String> = ["/work/demo".to_string()].into_iter().collect();
    let protection = catalog.protection(
        &protected_set,
        &ProjectSpaceIndex::empty(),
        &HashMap::new(),
        Some(adapter.as_ref()),
    );
    assert!(protection.blocks(&s1, Some(adapter.as_ref())));
    assert!(protection.blocks(&artifact1, Some(adapter.as_ref())));
    let parent_dir = make_item(
        home,
        ".claude/file-history",
        "claude-code",
        ScanCategory::Cache,
        CleanupRecommendation::Recommended,
        50,
        true,
    );
    assert!(protection.blocks(&parent_dir, Some(adapter.as_ref())));
    assert!(!protection.blocks(&conflict_s, Some(adapter.as_ref())));

    // Repo worktree item referencing the protected workspace is also blocked.
    let mut repo_wt = make_item(
        home,
        "code/demo/.worktrees/wt1",
        "_generic-worktrees",
        ScanCategory::Custom,
        CleanupRecommendation::ReviewSuggested,
        200,
        true,
    );
    repo_wt.safety_profile = RuleSafetyProfile::RepoWorktree;
    repo_wt.project_evidence = Some(SessionProjectEvidence::Reported("/work/demo".to_string()));
    assert!(protection.blocks(&repo_wt, Some(adapter.as_ref())));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn project_space_index_deduplicates_bytes_ranks_representatives_and_consolidates_multica() {
    let (root, adapter) = make_sandbox();
    let home_buf = adapter.home_directory();
    let home = home_buf.as_path();
    let repo_root = PlatformPath::normalize_path(&home.join("code/app"));
    let repo_git = format!("{repo_root}/.git");

    let mut coverage = make_item(
        home,
        "code/app/.worktrees/task",
        "_generic-worktrees",
        ScanCategory::Sessions,
        CleanupRecommendation::ReviewSuggested,
        100,
        true,
    );
    coverage.requires_individual_selection = true;
    coverage.worktree_subpath = Some(".".to_string());
    coverage.project_evidence = Some(SessionProjectEvidence::Reported(repo_root.clone()));

    let mut dup_dir = make_item(
        home,
        "code/app/.worktrees/task",
        "duplicate",
        ScanCategory::Sessions,
        CleanupRecommendation::ReviewSuggested,
        100,
        true,
    );
    dup_dir.requires_individual_selection = true;
    dup_dir.project_evidence = Some(SessionProjectEvidence::Reported(repo_root.clone()));

    let mut child = make_item(
        home,
        "code/app/.worktrees/task/file",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::Recommended,
        15,
        false,
    );
    child.project_evidence = Some(SessionProjectEvidence::Reported(repo_root.clone()));

    let mut similar = make_item(
        home,
        "code/app/.worktrees/task-extra",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::Recommended,
        25,
        false,
    );
    similar.project_evidence = Some(SessionProjectEvidence::Reported(repo_root.clone()));

    let mut locked = make_item(
        home,
        "protected.jsonl",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::NotRecommended,
        30,
        false,
    )
    .with_hard_protection("locked", None);
    locked.project_evidence = Some(SessionProjectEvidence::Reported(repo_root.clone()));

    let mut review = make_item(
        home,
        "manual.jsonl",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::ReviewSuggested,
        5,
        false,
    );
    review.requires_individual_selection = true;
    review.project_evidence = Some(SessionProjectEvidence::Reported(repo_root.clone()));

    // Multica non-Git task sandboxes collapse into a single ephemeral project named "ai-cleaner".
    let multica_a_path = PlatformPath::normalize_path(
        &home.join("multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-47-37c75ce224a5"),
    );
    let multica_b_path = PlatformPath::normalize_path(
        &home.join("multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-48-111122223333"),
    );
    let mut multica_a = make_item(
        home,
        "multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-47-37c75ce224a5",
        "multica",
        ScanCategory::Custom,
        CleanupRecommendation::ReviewSuggested,
        400,
        true,
    );
    multica_a.is_session_artifact = true;
    multica_a.project_evidence = Some(SessionProjectEvidence::Reported(multica_a_path));

    let mut multica_b = make_item(
        home,
        "multica_workspaces_demo/ai-cleaner-e6d4d93c2628/aicl-48-111122223333",
        "multica",
        ScanCategory::Custom,
        CleanupRecommendation::ReviewSuggested,
        200,
        true,
    );
    multica_b.is_session_artifact = true;
    multica_b.project_evidence = Some(SessionProjectEvidence::Reported(multica_b_path));

    let items = vec![
        dup_dir.clone(),
        coverage.clone(),
        child.clone(),
        similar.clone(),
        locked.clone(),
        review.clone(),
        multica_a,
        multica_b,
    ];

    let repo_root_clone = repo_root.clone();
    let repo_git_clone = repo_git.clone();
    let index = ProjectSpaceIndex::build_from_items(
        &items,
        &[],
        adapter.as_ref(),
        || false,
        move |raw| {
            if raw == repo_root_clone {
                ProjectSpaceResolution {
                    id: ProjectSpaceID::Git(repo_git_clone.clone()),
                    root_path: Some(repo_root_clone.clone()),
                    is_main_repo: true,
                }
            } else {
                ProjectSpaceResolution::fallback_workspace(raw)
            }
        },
    );

    let summaries = index.summaries(&items, Some(adapter.as_ref()));
    assert_eq!(summaries.len(), 2);

    // Multica (600 bytes) sorts ahead of app (160 bytes).
    let multica_summary = &summaries[0];
    assert_eq!(multica_summary.name, "ai-cleaner");
    assert_eq!(multica_summary.space_kind, ProjectSpaceKind::Ephemeral);
    assert_eq!(multica_summary.identified_bytes, 600);
    assert_eq!(multica_summary.task_workspace_count, 2);
    assert_eq!(multica_summary.client_ids, vec!["multica".to_string()]);

    let app_summary = &summaries[1];
    assert_eq!(app_summary.name, "app");
    assert_eq!(app_summary.space_kind, ProjectSpaceKind::GitRepo);
    // 100 (coverage covers child 15) + 25 (similar) + 30 (locked) + 5 (review) = 160
    assert_eq!(app_summary.identified_bytes, 160);
    // Recommended subset independently deduplicated: child (15) + similar (25) = 40
    assert_eq!(app_summary.recommended_bytes, 40);

    // Representative selection prefers `worktree_subpath.is_some()` (`coverage` over `dup_dir`).
    let details = index.items(&app_summary.id, &items, Some(adapter.as_ref()));
    assert!(details.iter().any(|i| i.id == coverage.id));
    assert!(!details.iter().any(|i| i.id == dup_dir.id));

    // Protection state transitions: None -> Partial -> Full (via project space wire ID).
    let empty_protection = ProjectLocationMatcher::new(&[], Some(adapter.as_ref()), &[], HashSet::new());
    assert_eq!(
        index.protection_state(
            &app_summary.id,
            &details,
            &empty_protection,
            &HashMap::new(),
            Some(adapter.as_ref()),
        ),
        ProjectSpaceProtectionState::None
    );

    let partial_protection = ProjectLocationMatcher::new(
        &[similar.path.clone()],
        Some(adapter.as_ref()),
        &[],
        HashSet::new(),
    );
    assert_eq!(
        index.protection_state(
            &app_summary.id,
            &details,
            &partial_protection,
            &HashMap::new(),
            Some(adapter.as_ref()),
        ),
        ProjectSpaceProtectionState::Partial
    );

    let mut protected_spaces = HashMap::new();
    protected_spaces.insert(app_summary.id.wire_value(), HashSet::new());
    assert_eq!(
        index.protection_state(
            &app_summary.id,
            &details,
            &empty_protection,
            &protected_spaces,
            Some(adapter.as_ref()),
        ),
        ProjectSpaceProtectionState::Full
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn windows_and_linux_project_space_paths_normalize_and_classify() {
    assert_eq!(
        ProjectSpaceID::Git("C:/Users/demo/repo/.git".to_string()).display_path(),
        Some("C:/Users/demo/repo".to_string())
    );
    assert_eq!(
        ProjectSpaceID::Git("/home/demo/repo/.git".to_string()).display_path(),
        Some("/home/demo/repo".to_string())
    );

    let hint = BuiltInCatalog::project_space_hints(PlatformKind::Windows)
        .into_iter()
        .find(|h| h.kind == aicleaner_core::rules::ProjectSpaceHintKind::WorkspaceContainer)
        .expect("windows multica hint");
    let win_norm = PlatformPath::normalize(
        r"C:\Users\demo\multica_workspaces_win\ai-cleaner-e6d4d93c2628\aicl-47",
    );
    let (container_path, container_name) = hint.workspace_container(&win_norm).expect("container");
    assert_eq!(
        container_path,
        "C:/Users/demo/multica_workspaces_win/ai-cleaner-e6d4d93c2628"
    );
    assert_eq!(container_name, "ai-cleaner");
    assert!(hint.matches_bare_repository(r"C:\Users\demo\multica_workspaces\.repos\id\repo.git"));
    assert!(!hint.matches_bare_repository(r"C:\Users\demo\.repos\multica_workspaces\id\repo.git"));

    let (root, adapter) = make_sandbox();
    let home_buf = adapter.home_directory();
    let home = home_buf.as_path();
    let win_temp = make_item(home, "win-temp", "codex", ScanCategory::Sessions, CleanupRecommendation::ReviewSuggested, 100, false);
    let win_codex = make_item(home, "win-codex", "codex", ScanCategory::Sessions, CleanupRecommendation::ReviewSuggested, 200, false);
    let linux_tmp = make_item(home, "linux-tmp", "codex", ScanCategory::Sessions, CleanupRecommendation::ReviewSuggested, 300, false);
    let win_repo = make_item(home, "win-repo", "codex", ScanCategory::Sessions, CleanupRecommendation::ReviewSuggested, 400, false);

    let mut project_by_item = HashMap::new();
    project_by_item.insert(
        win_temp.id.clone(),
        ProjectSpaceID::Workspace(r"C:\Users\demo\AppData\Local\Temp\agent-run".to_string()),
    );
    project_by_item.insert(
        win_codex.id.clone(),
        ProjectSpaceID::Workspace(r"C:\Users\demo\Documents\Codex\2026-07-15\chat".to_string()),
    );
    project_by_item.insert(
        linux_tmp.id.clone(),
        ProjectSpaceID::Workspace("/var/tmp/agent-run".to_string()),
    );
    project_by_item.insert(
        win_repo.id.clone(),
        ProjectSpaceID::Git("C:/Users/demo/repo/.git".to_string()),
    );

    let mut kind_by_item = HashMap::new();
    kind_by_item.insert(win_temp.id.clone(), ProjectSpaceItemKind::TaskWorkspace);
    kind_by_item.insert(win_codex.id.clone(), ProjectSpaceItemKind::Session);
    kind_by_item.insert(linux_tmp.id.clone(), ProjectSpaceItemKind::TaskWorkspace);
    kind_by_item.insert(win_repo.id.clone(), ProjectSpaceItemKind::Session);

    let index = ProjectSpaceIndex::new(project_by_item, kind_by_item, HashMap::new(), HashMap::new());
    let summaries: HashMap<_, _> = index
        .summaries(&[win_temp, win_codex, linux_tmp, win_repo], None)
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();

    assert_eq!(
        summaries[&ProjectSpaceID::Workspace(r"C:\Users\demo\AppData\Local\Temp\agent-run".to_string())].space_kind,
        ProjectSpaceKind::Ephemeral
    );
    assert_eq!(
        summaries[&ProjectSpaceID::Workspace(r"C:\Users\demo\Documents\Codex\2026-07-15\chat".to_string())].space_kind,
        ProjectSpaceKind::Ephemeral
    );
    assert_eq!(
        summaries[&ProjectSpaceID::Workspace("/var/tmp/agent-run".to_string())].space_kind,
        ProjectSpaceKind::Ephemeral
    );
    assert_eq!(
        summaries[&ProjectSpaceID::Git("C:/Users/demo/repo/.git".to_string())].space_kind,
        ProjectSpaceKind::GitRepo
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn scan_report_project_exclusions_protection_and_project_buckets() {
    let (root, adapter) = make_sandbox();
    let home_buf = adapter.home_directory();
    let home = home_buf.as_path();

    let mut s_alpha = make_item(
        home,
        ".claude/projects/alpha/s1.jsonl",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::ReviewSuggested,
        500,
        false,
    );
    s_alpha.project_evidence = Some(SessionProjectEvidence::Reported("/work/alpha".to_string()));
    s_alpha.requires_individual_selection = true;

    let mut s_beta = make_item(
        home,
        ".claude/projects/beta/s2.jsonl",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::Recommended,
        300,
        false,
    );
    s_beta.project_evidence = Some(SessionProjectEvidence::Reported("/work/beta".to_string()));

    let s_unknown = make_item(
        home,
        ".claude/projects/unknown/s3.jsonl",
        "claude-code",
        ScanCategory::Sessions,
        CleanupRecommendation::Recommended,
        100,
        false,
    );

    let parent_alpha = make_item(
        home,
        ".claude/projects/alpha",
        "claude-code",
        ScanCategory::Cache,
        CleanupRecommendation::Recommended,
        500,
        true,
    );

    let summary = ClientScanSummary::new(
        dummy_profile("claude-code"),
        vec![s_alpha.clone(), s_beta.clone(), s_unknown.clone(), parent_alpha.clone()],
        Vec::new(),
        0,
    );
    let report = ScanReport::new(
        FileTimestamp::new(1_700_000_000, 0),
        vec![summary],
        1,
        1,
        0,
        None,
    );

    // Project buckets keep first-appearance order and place Unidentified last.
    let catalog = ProjectSessionCatalog::from_items(&report.project_items);
    let buckets = ScanItemProjectBuckets::from_items(&[s_unknown.clone(), s_alpha.clone(), s_beta.clone()], &catalog);
    assert_eq!(buckets.sections.len(), 3);
    assert_eq!(
        buckets.sections[0].project,
        SessionProjectID::Workspace("/work/alpha".to_string())
    );
    assert_eq!(buckets.sections[0].individual_only_count, 1);
    assert_eq!(buckets.sections[0].bulk_selectable_count, 0);
    assert_eq!(
        buckets.sections[1].project,
        SessionProjectID::Workspace("/work/beta".to_string())
    );
    assert_eq!(buckets.sections[1].bulk_selectable_count, 1);
    assert_eq!(buckets.sections[2].project, SessionProjectID::Unidentified);

    // Project-level exclusion hides both the session AND its enclosing directory `parent_alpha`.
    let excl = ExcludedItemRecord::new(
        "/work/alpha",
        "alpha",
        "claude-code",
        "Claude Code",
        ScanCategory::Sessions,
        true,
        FileTimestamp::new(1_700_000_000, 0),
        None,
        Some(true),
    );
    let filtered = report.filtering_excluded_records(&[excl], Some(&catalog), Some(adapter.as_ref()));
    let remaining_ids: HashSet<String> = filtered.all_items().into_iter().map(|i| i.id).collect();
    assert!(!remaining_ids.contains(&s_alpha.id));
    assert!(!remaining_ids.contains(&parent_alpha.id));
    assert!(remaining_ids.contains(&s_beta.id));
    assert!(remaining_ids.contains(&s_unknown.id));

    // Applying project protection moves blocked items into `protected_items` with `core.projectProtected`.
    let protected_set: HashSet<String> = ["/work/beta".to_string()].into_iter().collect();
    let protection = catalog.protection(
        &protected_set,
        &ProjectSpaceIndex::empty(),
        &HashMap::new(),
        Some(adapter.as_ref()),
    );
    let protected_report = filtered.applying_project_protection(&protection, Some(adapter.as_ref()));
    assert_eq!(protected_report.all_items().len(), 1);
    assert_eq!(protected_report.all_items()[0].id, s_unknown.id);
    assert_eq!(protected_report.all_protected_items().len(), 1);
    let locked = &protected_report.all_protected_items()[0];
    assert_eq!(locked.id, s_beta.id);
    assert_eq!(locked.recommendation, CleanupRecommendation::NotRecommended);
    assert_eq!(
        locked.hard_protection_message.as_ref().map(|m| m.key.as_str()),
        Some("core.projectProtected")
    );

    let _ = std::fs::remove_dir_all(&root);
}
