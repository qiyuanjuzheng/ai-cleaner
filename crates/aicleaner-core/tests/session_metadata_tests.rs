use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use aicleaner_core::models::{
    CleanupRecommendation, GitWorktreeInfo, RuleSafetyProfile, ScanCategory, ScanTargetMode,
    SessionProjectEvidence,
};
use aicleaner_core::platform::{PlatformAdapter, SandboxPlatformAdapter};
use aicleaner_core::rules::{
    PromptExtractionRule, ScanRule, SessionArtifactKind, SessionMetadataRule,
};
use aicleaner_core::safety::SafetyGuard;
use aicleaner_core::scan::{ClientSessionIndex, SessionMetadataReader};
use aicleaner_core::utilities::generate_uuid_v4;
use rusqlite::Connection;

struct SessionFixture {
    root: PathBuf,
    platform: Arc<SandboxPlatformAdapter>,
    safety_guard: SafetyGuard,
    reader: SessionMetadataReader,
}

impl SessionFixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("aicleaner-sess-test-{}", generate_uuid_v4()));
        let home = root.join("home");
        let data = root.join("data");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        let mut sandbox = SandboxPlatformAdapter::new(home);
        sandbox.custom_user_data_directory = Some(data);
        let platform = Arc::new(sandbox);
        let safety_guard = SafetyGuard::new(platform.clone(), None, HashSet::new());
        let reader = SessionMetadataReader::new(Some(platform.clone()));
        Self {
            root,
            platform,
            safety_guard,
            reader,
        }
    }

    fn home(&self) -> PathBuf {
        self.platform.home_directory()
    }

    fn write_file(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let path = self.home().join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&path, bytes).unwrap();
        path
    }
}

impl Drop for SessionFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn compress_zstd(input: &[u8]) -> Vec<u8> {
    let bound = zstd_safe::compress_bound(input.len());
    let mut out = vec![0u8; bound];
    let written = zstd_safe::compress(&mut out, input, 3).expect("zstd compress");
    out.truncate(written);
    out
}

#[test]
fn parses_jsonl_tail_titles_compressed_zst_and_prompt_extraction_rules() {
    let f = SessionFixture::new();

    // 1. Plain JSONL with ignored system reminder, sidechain skip, real user prompt, and tail customTitle.
    let mut body = String::new();
    body.push_str(r#"{"type":"session_meta","payload":{"id":"11111111-1111-4111-8111-111111111111","cwd":"/work/products/my-app"}}"#);
    body.push('\n');
    body.push_str(r#"{"type":"user","isSidechain":true,"message":{"role":"user","content":"sidechain noise"}}"#);
    body.push('\n');
    body.push_str(r#"{"type":"user","message":{"role":"user","content":"<system-reminder>ignore me</system-reminder>"}}"#);
    body.push('\n');
    body.push_str(r#"{"type":"user","message":{"role":"user","content":"Fix database migration deadlock"}}"#);
    body.push('\n');
    // Pad past 262 KiB head cap so tail scanner must read the end of the file.
    let filler_line = format!("{{\"type\":\"assistant\",\"text\":\"{}\"}}\n", "x".repeat(4096));
    for _ in 0..70 {
        body.push_str(&filler_line);
    }
    body.push_str(r#"{"type":"custom-title","customTitle":"Renamed Migration Fix"}"#);
    body.push('\n');

    let jsonl = f.write_file(".codex/sessions/rollout-2026-11-02T08-42-37-11111111-1111-4111-8111-111111111111.jsonl", body.as_bytes());
    let preview = f.reader.read_jsonl_preview(&jsonl, None);
    assert_eq!(preview.session_id.as_deref(), Some("11111111-1111-4111-8111-111111111111"));
    assert_eq!(preview.project_name.as_deref(), Some("my-app"));
    assert_eq!(preview.prompt_snippet.as_deref(), Some("Fix database migration deadlock"));
    assert_eq!(preview.title.as_deref(), Some("Renamed Migration Fix"));

    // 2. Zstandard compressed `.jsonl.zstd` with DeepSeek `session/title`.
    let zstd_payload = concat!(
        "{\"type\":\"session\",\"id\":\"22222222-2222-4222-8222-222222222222\",\"cwd\":\"/work/deepseek-demo\"}\n",
        "{\"type\":\"user/message\",\"data\":{\"content\":\"Implement streaming zstd reader\"}}\n",
        "{\"type\":\"session/title\",\"data\":{\"title\":\"Streaming Zstd Reader\"}}\n"
    );
    let compressed = compress_zstd(zstd_payload.as_bytes());
    let zstd_file = f.write_file(".dsh/sessions/session-22222222-2222-4222-8222-222222222222/session.v4.jsonl.zstd", &compressed);
    let zpreview = f.reader.read_jsonl_preview(&zstd_file, None);
    assert_eq!(zpreview.project_name.as_deref(), Some("deepseek-demo"));
    assert_eq!(zpreview.title.as_deref(), Some("Streaming Zstd Reader"));
    assert_eq!(zpreview.prompt_snippet.as_deref(), Some("Implement streaming zstd reader"));

    // 3. PromptExtractionRule with boilerplate stripping + block marker + toolResultTitleFields.
    let extraction = PromptExtractionRule {
        boilerplate_prefixes: vec!["You are working on".to_string()],
        inline_markers: vec!["Issue:".to_string()],
        block_markers: vec!["## Task".to_string()],
        tool_result_title_fields: vec!["title".to_string()],
        tool_result_context_keys: vec!["identifier".to_string()],
    };
    let wrapped_jsonl = concat!(
        "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"You are working on a ticket\\n\\n## Task\\nRefactor auth token store\\n\\n## Notes\"}}\n",
        "{\"type\":\"message\",\"message\":{\"role\":\"toolResult\",\"content\":\"{\\\"identifier\\\":\\\"AICL-42\\\",\\\"title\\\":\\\"Token Store Cleanup\\\"}\"}}\n"
    );
    let wpreview = f.reader.parse_jsonl_preview(wrapped_jsonl.as_bytes(), Some(&extraction));
    assert_eq!(wpreview.prompt_snippet.as_deref(), Some("Refactor auth token store"));
    assert_eq!(wpreview.title.as_deref(), Some("Token Store Cleanup"));
}

#[test]
fn loads_codex_claude_workbuddy_zcode_opencode_and_antigravity_indexes() {
    let f = SessionFixture::new();
    let home = f.home();

    // 1. Claude Code sessions-index.json
    let claude_sid = "11111111-1111-4111-8111-111111111111";
    f.write_file(
        ".claude/projects/-Users-dev-workspace-alpha/sessions-index.json",
        format!(
            r#"{{"originalPath":"/work/alpha","entries":[{{"sessionId":"{claude_sid}","summary":"Alpha Summary","firstPrompt":"Fix alpha","projectPath":"/work/alpha"}}]}}"#
        )
        .as_bytes(),
    );
    let claude_idx = f.reader.load_client_session_index(
        Some("loadClaudeCodeIndex"),
        &home,
        &f.safety_guard,
        &|| false,
    );
    assert_eq!(
        claude_idx.lookup(claude_sid).and_then(|r| r.summary.as_deref()),
        Some("Alpha Summary")
    );
    assert_eq!(
        claude_idx.exact_project(claude_sid, false),
        Some(SessionProjectEvidence::ExactIndex("/work/alpha".to_string()))
    );

    // 2. Codex session_index.jsonl (overrides sqlite title) + state_3.sqlite + subagent parent inheritance
    let parent_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let child_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    f.write_file(
        ".codex/session_index.jsonl",
        format!(r#"{{"id":"{parent_id}","thread_name":"Pinned Parent Title"}}"#).as_bytes(),
    );
    let db_path = home.join(".codex/state_3.sqlite");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE threads (id TEXT, title TEXT, cwd TEXT, source TEXT, first_user_message TEXT);",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO threads VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![parent_id, "SQLite Lower Priority Title", "/work/codex-app", "", "first"],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO threads VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![
            child_id,
            "",
            "/work/codex-app",
            format!(r#"{{"subagent":{{"thread_spawn":{{"parent_thread_id":"{parent_id}"}}}}}}"#),
            ""
        ],
    )
    .unwrap();
    drop(conn);

    let codex_idx = f.reader.load_client_session_index(
        Some("loadCodexIndex"),
        &home,
        &f.safety_guard,
        &|| false,
    );
    assert_eq!(
        codex_idx.lookup(parent_id).and_then(|r| r.title.as_deref()),
        Some("Pinned Parent Title")
    );
    assert_eq!(
        codex_idx.lookup(child_id).and_then(|r| r.title.as_deref()),
        Some("Pinned Parent Title（子代理）")
    );

    // 3. Antigravity conversation_summaries.db with multi-workspace conflict + FTS fallback
    let ag_db_path = home.join(".gemini/antigravity/conversation_summaries.db");
    std::fs::create_dir_all(ag_db_path.parent().unwrap()).unwrap();
    let ag_conn = Connection::open(&ag_db_path).unwrap();
    ag_conn
        .execute_batch(
            "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, project_id TEXT);
             CREATE TABLE conversations_fts (conversation_id TEXT, title TEXT, workspace TEXT, project TEXT, user_body TEXT);",
        )
        .unwrap();
    ag_conn
        .execute(
            "INSERT INTO conversation_summaries VALUES ('c1', 'Single Repo', 'prev', '[\"file:///work/one\"]', NULL)",
            [],
        )
        .unwrap();
    ag_conn
        .execute(
            "INSERT INTO conversation_summaries VALUES ('c2', 'Multi Repo', 'prev', '[\"file:///work/one\",\"file:///work/two\"]', NULL)",
            [],
        )
        .unwrap();
    ag_conn
        .execute(
            "INSERT INTO conversations_fts VALUES ('c3', 'FTS Title', '/work/fts-proj', NULL, 'hello world')",
            [],
        )
        .unwrap();
    drop(ag_conn);

    let ag_idx = f.reader.load_client_session_index(
        Some("loadAntigravityIndex"),
        &home,
        &f.safety_guard,
        &|| false,
    );
    assert_eq!(
        ag_idx.exact_project("c1", false),
        Some(SessionProjectEvidence::ExactIndex("/work/one".to_string()))
    );
    assert_eq!(
        ag_idx.exact_project("c2", false),
        Some(SessionProjectEvidence::Conflict)
    );
    assert_eq!(
        ag_idx.lookup("c3").and_then(|r| r.title.as_deref()),
        Some("FTS Title")
    );
}

#[test]
fn directory_artifact_and_task_workspace_adapters_produce_expected_metadata() {
    let f = SessionFixture::new();

    // 1. Copilot workspace.yaml directory adapter
    let copilot_dir = f.home().join(".copilot/session-state/ses-copilot-1");
    f.write_file(
        ".copilot/session-state/ses-copilot-1/workspace.yaml",
        b"summary: \"Add retry logic\"\ncwd: /work/payments\n",
    );
    let copilot_meta = f.reader.flat_session_metadata(
        &copilot_dir,
        true,
        Some(&SessionMetadataRule {
            artifact: None,
            directory: None,
            indexed_file: None,
            directory_adapter: Some("readCopilotSessionDirectory".to_string()),
            artifact_adapter: None,
        }),
        &ClientSessionIndex::new(),
        None,
    );
    assert_eq!(copilot_meta.display_name, "payments · Add retry logic");
    assert_eq!(copilot_meta.project_name.as_deref(), Some("payments"));

    // 2. Cursor store.db hex-encoded JSON adapter
    let cursor_dir = f.home().join(".cursor/chats/chat-1");
    let store_db = cursor_dir.join("store.db");
    std::fs::create_dir_all(&cursor_dir).unwrap();
    let conn = Connection::open(&store_db).unwrap();
    conn.execute_batch("CREATE TABLE meta (key TEXT, value TEXT);").unwrap();
    let raw_json = br#"{"name":"Cursor UI Polish","cwd":"/work/desktop-ui"}"#;
    let hex_str: String = raw_json.iter().map(|b| format!("{b:02x}")).collect();
    conn.execute("INSERT INTO meta VALUES ('0', ?1)", rusqlite::params![hex_str])
        .unwrap();
    drop(conn);

    let cursor_meta = f.reader.flat_session_metadata(
        &cursor_dir,
        true,
        Some(&SessionMetadataRule {
            artifact: None,
            directory: None,
            indexed_file: None,
            directory_adapter: Some("readCursorChatDirectory".to_string()),
            artifact_adapter: None,
        }),
        &ClientSessionIndex::new(),
        None,
    );
    assert_eq!(cursor_meta.display_name, "desktop-ui · Cursor UI Polish");

    // 3. Gemini tmp artifact adapter
    let gem_dir = f.home().join(".gemini/tmp/hash-123");
    f.write_file(".gemini/tmp/hash-123/.project_root", b"/work/gemini-lab\n");
    f.write_file(
        ".gemini/tmp/hash-123/chats/chat1.json",
        br#"{"title":"Explore Embeddings"}"#,
    );
    let gem_rule = ScanRule {
        id: "gemini-tmp".to_string(),
        display_name: "Gemini Tmp".to_string(),
        path: ".gemini/tmp".to_string(),
        category: ScanCategory::Temporary,
        mode: ScanTargetMode::Children,
        recommendation: CleanupRecommendation::Recommended,
        explanation: "临时会话缓存".to_string(),
        allowed_file_suffixes: Vec::new(),
        is_session_archive: None,
        safety_profile: RuleSafetyProfile::Standard,
        workspace_max_depth: 2,
        exclude_dir_names: Vec::new(),
        skip_hidden_dirs: true,
        any_markers: Vec::new(),
        lock_files: Vec::new(),
        worktree_subpath: None,
        workspace_completion: None,
        prompt_extraction: None,
        session_metadata: Some(SessionMetadataRule {
            artifact: Some(SessionArtifactKind::TemporaryDirectory),
            directory: None,
            indexed_file: None,
            directory_adapter: None,
            artifact_adapter: Some("readGeminiTmpMetadata".to_string()),
        }),
        include_in_uninstall: true,
        from_plugin: false,
    };
    let gem_meta = f
        .reader
        .session_artifact_metadata(&gem_dir, true, &gem_rule, 2, &ClientSessionIndex::new());
    assert_eq!(gem_meta.display_name, "临时会话 · gemini-lab · Explore Embeddings");

    // 4. Task workspace metadata with linked Git worktree pointing to standard `<repo>/.git`
    let wt_info = GitWorktreeInfo {
        worktree_path: PathBuf::from("/Users/dev/.codex/worktrees/2f46/ai-cleaner"),
        git_dir_path: PathBuf::from("/work/ai-cleaner/.git/worktrees/ai-cleaner"),
        common_git_dir_path: PathBuf::from("/work/ai-cleaner/.git"),
        is_locked: false,
        has_uncommitted_changes: Some(false),
        has_unmerged_commits: Some(false),
        registration_identity: None,
    };
    let tw_meta = f.reader.task_workspace_metadata(
        Path::new("/Users/dev/.codex/worktrees/2f46/ai-cleaner"),
        Some("2f46"),
        Some(&wt_info),
        Some("Finished Refactor"),
        &ClientSessionIndex::new(),
    );
    assert_eq!(tw_meta.project_name.as_deref(), Some("ai-cleaner"));
    assert_eq!(
        tw_meta.project_evidence,
        Some(SessionProjectEvidence::Reported("/work/ai-cleaner".to_string()))
    );
    assert!(tw_meta.display_name.contains("Finished Refactor"));
}

#[test]
fn decodes_windows_drive_prefixed_encoded_project_names() {
    assert_eq!(
        SessionMetadataReader::decode_encoded_project_name("C--Users-Alice-workspace-ai-cleaner")
            .as_deref(),
        Some("ai-cleaner")
    );
    assert_eq!(
        SessionMetadataReader::decode_encoded_project_name("E--workspace-ai-cleaner").as_deref(),
        Some("ai-cleaner")
    );
    assert_eq!(
        SessionMetadataReader::decode_encoded_project_name("-Users-alice-projects-demo-app")
            .as_deref(),
        Some("demo-app")
    );
}
