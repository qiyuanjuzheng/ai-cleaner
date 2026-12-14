use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::platform::{PlatformAdapter, PlatformPath};
use crate::readers::ReadOnlySQLiteReader;
use crate::safety::SafetyGuard;
use crate::scan::session_metadata::{
    file_name_str, is_uuid_string, join_non_empty, ClientSessionIndex, SessionItemMetadata,
    SessionMetadataReader, SessionRecord,
};

/// 1:1 port of Swift `BuiltInSessionAdapters` (from `EmbeddedSessionAdapters.swift`).
pub(crate) fn run_index_adapter(
    reader: &SessionMetadataReader,
    adapter_name: &str,
    index: &mut ClientSessionIndex,
    home_directory: &Path,
    safety_guard: &SafetyGuard,
    is_cancelled: &dyn Fn() -> bool,
) {
    match adapter_name {
        "loadAntigravityIndex" => load_antigravity_index(reader, index, home_directory, is_cancelled),
        "loadClaudeCodeIndex" => {
            load_claude_code_index(reader, index, home_directory, safety_guard, is_cancelled)
        }
        "loadCodexIndex" => {
            load_codex_index(reader, index, home_directory, safety_guard, is_cancelled)
        }
        "loadOpenCodeIndex" => load_opencode_index(reader, index, home_directory, is_cancelled),
        "loadWorkBuddyIndex" => load_workbuddy_index(reader, index, home_directory, is_cancelled),
        "loadZCodeIndex" => load_zcode_index(reader, index, home_directory, is_cancelled),
        _ => {}
    }
}

pub(crate) fn run_directory_adapter(
    reader: &SessionMetadataReader,
    adapter_name: &str,
    dir_path: &Path,
    session_index: &ClientSessionIndex,
) -> Option<SessionItemMetadata> {
    match adapter_name {
        "readCodexMulticaSessionDirectory" => {
            read_codex_multica_session_directory(reader, dir_path, session_index)
        }
        "readCopilotSessionDirectory" => read_copilot_session_directory(reader, dir_path),
        "readCursorChatDirectory" => read_cursor_chat_directory(reader, dir_path),
        "readJanThreadDirectory" => read_jan_thread_directory(reader, dir_path),
        "readOpenCodeSessionDirectory" => {
            read_opencode_session_directory(reader, dir_path, session_index)
        }
        _ => None,
    }
}

pub(crate) fn run_artifact_adapter(
    reader: &SessionMetadataReader,
    adapter_name: &str,
    dir_path: &Path,
    _session_index: &ClientSessionIndex,
    rule_explanation: &str,
) -> Option<SessionItemMetadata> {
    match adapter_name {
        "readGeminiTmpMetadata" => read_gemini_tmp_metadata(reader, dir_path, rule_explanation),
        _ => None,
    }
}

// MARK: - Claude Code

fn load_claude_code_index(
    reader: &SessionMetadataReader,
    index: &mut ClientSessionIndex,
    home_directory: &Path,
    safety_guard: &SafetyGuard,
    is_cancelled: &dyn Fn() -> bool,
) {
    let projects_root = home_directory.join(".claude/projects");
    if !safety_guard
        .validate_built_in_container(&projects_root)
        .is_allowed()
    {
        return;
    }
    let Some(project_dirs) =
        SessionMetadataReader::list_directory_entries(&projects_root, false, reader.platform_ref())
    else {
        return;
    };

    for dir in project_dirs {
        if is_cancelled() {
            break;
        }
        if !SessionMetadataReader::is_directory_non_symlink(&dir, reader.platform_ref()) {
            continue;
        }
        let idx_file = dir.join("sessions-index.json");
        let Some(data) = SessionMetadataReader::read_bounded_regular_file(
            &idx_file,
            1_048_576,
            reader.platform_ref(),
        ) else {
            continue;
        };
        let Some(root) = SessionMetadataReader::parse_json(&data) else {
            continue;
        };
        let Some(entries) = root.get("entries").and_then(Value::as_array) else {
            continue;
        };
        let root_original = SessionMetadataReader::non_blank(root.get("originalPath"));
        let fallback_project = root_original
            .as_deref()
            .and_then(SessionMetadataReader::project_name_from_path)
            .or_else(|| SessionMetadataReader::decode_encoded_project_name(&file_name_str(&dir)));

        for entry_val in entries {
            let Some(entry) = entry_val.as_object() else {
                continue;
            };
            let Some(session_id) = SessionMetadataReader::non_blank(entry.get("sessionId")) else {
                continue;
            };
            let summary = SessionMetadataReader::non_blank(entry.get("summary"));
            let first_prompt = entry
                .get("firstPrompt")
                .and_then(Value::as_str)
                .and_then(|s| SessionMetadataReader::sanitize_prompt_snippet(s, None));
            let project_path = SessionMetadataReader::non_blank(entry.get("projectPath"))
                .or_else(|| root_original.clone());
            let project_name = project_path
                .as_deref()
                .and_then(SessionMetadataReader::project_name_from_path)
                .or_else(|| fallback_project.clone());
            let record = SessionRecord {
                title: None,
                project_name,
                prompt_snippet: first_prompt,
                summary,
                workspace_path: project_path.clone(),
            };
            index.register(
                Some(&session_id),
                project_path.as_deref(),
                None,
                record,
                true,
                true,
                false,
            );
        }
    }
}

// MARK: - Codex

fn load_codex_index(
    reader: &SessionMetadataReader,
    index: &mut ClientSessionIndex,
    home_directory: &Path,
    safety_guard: &SafetyGuard,
    is_cancelled: &dyn Fn() -> bool,
) {
    // 1. `.codex/session_index.jsonl` (highest priority for user-saved thread_name)
    let index_path = home_directory.join(".codex/session_index.jsonl");
    if safety_guard
        .validate_built_in_container(&index_path)
        .is_allowed()
    {
        for (uuid, title) in read_codex_titles(reader, &index_path, is_cancelled) {
            index.register(
                Some(&uuid),
                None,
                None,
                SessionRecord {
                    title: Some(title),
                    ..Default::default()
                },
                false,
                true,
                false,
            );
        }
    }

    // 2. Read-only fallback `.codex/state_*.sqlite`
    let codex_root = home_directory.join(".codex");
    if let Some(state_db) = find_latest_codex_state_db(&codex_root, reader.platform_ref()) {
        ReadOnlySQLiteReader::with_read_only_database(&state_db, reader.platform_ref(), |db| {
            let mut rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
                db,
                &format!(
                    "SELECT id, SUBSTR(title, 1, 512), cwd, SUBSTR(source, 1, 512), SUBSTR(first_user_message, 1, 256) FROM threads LIMIT {}",
                    ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
                ),
                5,
                ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
                is_cancelled,
            );
            if rows.is_empty() {
                rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
                    db,
                    &format!(
                        "SELECT id, SUBSTR(title, 1, 512), cwd, NULL, NULL FROM threads LIMIT {}",
                        ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
                    ),
                    5,
                    ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
                    is_cancelled,
                );
            }

            let mut subagent_links: Vec<(String, String, Option<String>)> = Vec::new();
            for row in rows {
                let Some(id) = SessionMetadataReader::non_blank_str(row[0].as_deref()) else {
                    continue;
                };
                let cleaned_title = row[1]
                    .as_deref()
                    .and_then(SessionMetadataReader::sanitize_database_title);
                let cwd = SessionMetadataReader::non_blank_str(row[2].as_deref());
                let first_prompt = row[4]
                    .as_deref()
                    .and_then(|s| SessionMetadataReader::sanitize_prompt_snippet(s, None));
                let project_name = cwd
                    .as_deref()
                    .and_then(SessionMetadataReader::project_name_from_path);
                let record = SessionRecord {
                    title: cleaned_title,
                    project_name,
                    prompt_snippet: first_prompt,
                    summary: None,
                    workspace_path: cwd.clone(),
                };
                index.register(Some(&id), None, None, record.clone(), true, true, false);
                if let Some(ref cwd_str) = cwd {
                    let merged_record = index.lookup(&id).cloned().unwrap_or(record);
                    index.register(None, Some(cwd_str), None, merged_record, true, true, false);
                }

                if let Some(source_raw) = SessionMetadataReader::non_blank_str(row[3].as_deref()) {
                    if let Some(parent_id) = extract_parent_thread_id_from_source_json(&source_raw) {
                        subagent_links.push((id, parent_id, cwd));
                    }
                }
            }

            let mut parent_map: HashMap<String, String> = HashMap::new();
            for (child, parent, _) in &subagent_links {
                parent_map
                    .entry(child.to_lowercase())
                    .or_insert_with(|| parent.to_lowercase());
            }

            for (child_id, parent_id, cwd) in subagent_links {
                if index.lookup(&child_id).and_then(|r| r.title.as_ref()).is_some() {
                    continue;
                }
                let mut cursor = parent_id.to_lowercase();
                let mut visited: HashSet<String> = HashSet::new();
                visited.insert(child_id.to_lowercase());
                let mut resolved_parent: Option<SessionRecord> = None;

                for _ in 0..4 {
                    if !visited.insert(cursor.clone()) {
                        break;
                    }
                    if let Some(parent_rec) = index.lookup(&cursor) {
                        if parent_rec.best_title().is_some() {
                            resolved_parent = Some(parent_rec.clone());
                            break;
                        }
                    }
                    if let Some(next_parent) = parent_map.get(&cursor) {
                        cursor = next_parent.clone();
                    } else {
                        break;
                    }
                }

                if let Some(parent_rec) = resolved_parent {
                    if let Some(parent_title) = parent_rec.best_title() {
                        let project_name = cwd
                            .as_deref()
                            .and_then(SessionMetadataReader::project_name_from_path)
                            .or_else(|| parent_rec.project_name.clone());
                        let record = SessionRecord {
                            title: Some(SessionMetadataReader::format_subagent_title(parent_title)),
                            project_name,
                            prompt_snippet: None,
                            summary: None,
                            workspace_path: cwd.or(parent_rec.workspace_path),
                        };
                        index.register(Some(&child_id), None, None, record, true, false, false);
                    }
                }
            }
        });
    }
}

fn read_codex_multica_session_directory(
    reader: &SessionMetadataReader,
    dir_path: &Path,
    session_index: &ClientSessionIndex,
) -> Option<SessionItemMetadata> {
    let rollouts: Vec<PathBuf> = SessionMetadataReader::find_bounded_metadata_files(
        dir_path,
        5,
        8,
        &["jsonl", "zst"],
        reader.platform_ref(),
    )
    .into_iter()
    .filter(|p| file_name_str(p).starts_with("rollout-"))
    .collect();

    if rollouts.is_empty() {
        return None;
    }

    let mut project_name: Option<String> = None;
    let mut latest_title: Option<String> = None;
    let mut latest_snippet: Option<String> = None;

    for file in &rollouts {
        let meta = reader.rollout_session_metadata(file, session_index, None);
        if project_name.is_none() {
            project_name = meta.project_name;
        }
        if latest_title.is_none() {
            latest_title = meta.title;
        }
        if latest_snippet.is_none() {
            latest_snippet = meta
                .resolved_record
                .as_ref()
                .and_then(SessionRecord::best_title)
                .map(ToString::to_string);
        }
        if project_name.is_some() && (latest_title.is_some() || latest_snippet.is_some()) {
            break;
        }
    }

    let lead = latest_title.as_deref().or(latest_snippet.as_deref());
    if project_name.is_none() && lead.is_none() {
        return None;
    }
    let suffix = if rollouts.len() > 1 {
        format!(" 等 {}+ 条代理会话", rollouts.len())
    } else {
        String::new()
    };
    let label = match lead {
        Some(l) => format!("{l}{suffix}"),
        None => "工作区代理会话".to_string(),
    };
    let display_name = join_non_empty(&[project_name.as_deref(), Some(label.as_str())], " · ");
    Some(SessionItemMetadata {
        display_name,
        title: latest_title,
        project_name,
        ..Default::default()
    })
}

fn find_latest_codex_state_db(
    codex_root: &Path,
    platform: Option<&dyn PlatformAdapter>,
) -> Option<PathBuf> {
    let entries = SessionMetadataReader::list_directory_entries(codex_root, true, platform)?;
    let mut best_path: Option<PathBuf> = None;
    let mut best_version: i64 = -1;

    for url in entries {
        let name = file_name_str(&url);
        if !name.starts_with("state") || !name.ends_with(".sqlite") {
            continue;
        }
        if !SessionMetadataReader::is_regular_non_symlink(&url, platform) {
            continue;
        }
        let stem = &name[..name.len() - ".sqlite".len()];
        let version = if stem == "state" {
            0
        } else if let Some(v_str) = stem.strip_prefix("state_") {
            match v_str.parse::<i64>() {
                Ok(v) => v,
                Err(_) => continue,
            }
        } else {
            continue;
        };
        if version > best_version {
            best_version = version;
            best_path = Some(url);
        }
    }
    best_path
}

fn read_codex_titles(
    reader: &SessionMetadataReader,
    path: &Path,
    is_cancelled: &dyn Fn() -> bool,
) -> HashMap<String, String> {
    let Some(mut handle) = SessionMetadataReader::open_regular_file(path, reader.platform_ref())
    else {
        return HashMap::new();
    };
    let mut titles: HashMap<String, String> = HashMap::new();
    let mut pending_line: Vec<u8> = Vec::new();

    let consume_line = |line: &[u8], titles: &mut HashMap<String, String>| {
        if line.is_empty() || line.len() > SessionMetadataReader::HEAD_CHUNK_BYTES {
            return;
        }
        let Some(entry) = SessionMetadataReader::parse_json(line) else {
            return;
        };
        let Some(id_raw) = entry.get("id").and_then(Value::as_str) else {
            return;
        };
        if !is_uuid_string(id_raw) {
            return;
        }
        let Some(name_raw) = entry.get("thread_name").and_then(Value::as_str) else {
            return;
        };
        let key = id_raw.to_uppercase();
        if let Some(clean) = SessionMetadataReader::non_blank_str(Some(name_raw)) {
            titles.insert(key, clean);
        } else {
            titles.remove(&key);
        }
    };

    while !is_cancelled() {
        let Some(chunk) = handle.read_up_to(SessionMetadataReader::HEAD_CHUNK_BYTES) else {
            break;
        };
        if chunk.is_empty() {
            break;
        }
        for (idx, part) in chunk.split(|&b| b == b'\n').enumerate() {
            if idx > 0 {
                consume_line(&pending_line, &mut titles);
                pending_line.clear();
            }
            if pending_line.len() <= SessionMetadataReader::HEAD_CHUNK_BYTES {
                pending_line.extend_from_slice(part);
            }
        }
    }
    consume_line(&pending_line, &mut titles);
    titles
}

fn extract_parent_thread_id_from_source_json(raw: &str) -> Option<String> {
    if !raw.contains("parent_thread_id") {
        return None;
    }
    let val: Value = serde_json::from_str(raw).ok()?;
    SessionMetadataReader::extract_parent_thread_id(Some(&val))
}

// MARK: - WorkBuddy

fn load_workbuddy_index(
    reader: &SessionMetadataReader,
    index: &mut ClientSessionIndex,
    home_directory: &Path,
    is_cancelled: &dyn Fn() -> bool,
) {
    let candidates = [
        home_directory.join(".workbuddy/workbuddy.db"),
        home_directory.join(".workbuddy-ai/workbuddy.db"),
    ];
    for db_path in candidates {
        if !db_path.exists() {
            continue;
        }
        ReadOnlySQLiteReader::with_read_only_database(&db_path, reader.platform_ref(), |db| {
            let rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
                db,
                &format!(
                    "SELECT id, cwd, SUBSTR(title, 1, 256), SUBSTR(custom_title, 1, 256) FROM sessions ORDER BY updated_at DESC LIMIT {}",
                    ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
                ),
                4,
                ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
                is_cancelled,
            );
            for row in rows {
                let Some(id) = SessionMetadataReader::non_blank_str(row[0].as_deref()) else {
                    continue;
                };
                let cwd = SessionMetadataReader::non_blank_str(row[1].as_deref());
                let custom_title = row[3]
                    .as_deref()
                    .and_then(SessionMetadataReader::sanitize_database_title);
                let title = custom_title.or_else(|| {
                    row[2]
                        .as_deref()
                        .and_then(SessionMetadataReader::sanitize_database_title)
                });
                let project_name = cwd
                    .as_deref()
                    .and_then(SessionMetadataReader::project_name_from_path);
                let record = SessionRecord {
                    title,
                    project_name,
                    prompt_snippet: None,
                    summary: None,
                    workspace_path: cwd.clone(),
                };
                index.register(Some(&id), cwd.as_deref(), None, record, true, true, false);
            }
        });
    }
}

// MARK: - Cursor

fn read_cursor_chat_directory(
    reader: &SessionMetadataReader,
    dir_path: &Path,
) -> Option<SessionItemMetadata> {
    let store_dbs: Vec<PathBuf> = SessionMetadataReader::find_bounded_metadata_files(
        dir_path,
        2,
        4,
        &["db"],
        reader.platform_ref(),
    )
    .into_iter()
    .filter(|p| file_name_str(p) == "store.db")
    .collect();

    for db_path in store_dbs {
        let maybe_record = ReadOnlySQLiteReader::with_read_only_database(
            &db_path,
            reader.platform_ref(),
            |db| {
                let rows = ReadOnlySQLiteReader::query_string_rows(
                    db,
                    "SELECT value FROM meta WHERE key = '0' LIMIT 1",
                    1,
                    1,
                );
                let raw = rows.first()?.first()?.as_deref()?;
                let json_bytes = decode_hex_data(raw).unwrap_or_else(|| raw.as_bytes().to_vec());
                let json = SessionMetadataReader::parse_json(&json_bytes)?;
                let name = json
                    .get("name")
                    .and_then(Value::as_str)
                    .and_then(SessionMetadataReader::sanitize_database_title);
                let cwd = SessionMetadataReader::non_blank(json.get("cwd"))
                    .or_else(|| SessionMetadataReader::non_blank(json.get("workspace")));
                let project = cwd
                    .as_deref()
                    .and_then(SessionMetadataReader::project_name_from_path);
                if name.is_none() && project.is_none() {
                    return None;
                }
                Some(SessionRecord {
                    title: name,
                    project_name: project,
                    prompt_snippet: None,
                    summary: None,
                    workspace_path: cwd,
                })
            },
        )
        .flatten();

        if let Some(record) = maybe_record {
            let title = record.best_title().map(ToString::to_string);
            let dir_name = file_name_str(dir_path);
            let display_name = join_non_empty(
                &[
                    record.project_name.as_deref(),
                    Some(title.as_deref().unwrap_or(&dir_name)),
                ],
                " · ",
            );
            return Some(SessionItemMetadata {
                display_name,
                title,
                project_name: record.project_name.clone(),
                resolved_record: Some(record),
                ..Default::default()
            });
        }
    }
    None
}

fn decode_hex_data(hex: &str) -> Option<Vec<u8>> {
    let trimmed = hex.trim();
    if trimmed.len() < 2 || trimmed.len() % 2 != 0 {
        return None;
    }
    let mut bytes = Vec::with_capacity(trimmed.len() / 2);
    let raw = trimmed.as_bytes();
    for pair in raw.chunks_exact(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        bytes.push(((hi << 4) | lo) as u8);
    }
    Some(bytes)
}

// MARK: - ZCode

fn load_zcode_index(
    reader: &SessionMetadataReader,
    index: &mut ClientSessionIndex,
    home_directory: &Path,
    is_cancelled: &dyn Fn() -> bool,
) {
    let db_path = home_directory.join(".zcode/v2/tasks-index.sqlite");
    ReadOnlySQLiteReader::with_read_only_database(&db_path, reader.platform_ref(), |db| {
        let task_rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
            db,
            &format!(
                "SELECT task_id, SUBSTR(title, 1, 256), SUBSTR(cli_title, 1, 256), workspace_key, workspace_path, root_path FROM tasks ORDER BY updated_at DESC LIMIT {}",
                ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
            ),
            6,
            ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
            is_cancelled,
        );
        for row in task_rows {
            let task_id = SessionMetadataReader::non_blank_str(row[0].as_deref());
            let title = row[1]
                .as_deref()
                .and_then(SessionMetadataReader::sanitize_database_title)
                .or_else(|| {
                    row[2]
                        .as_deref()
                        .and_then(SessionMetadataReader::sanitize_database_title)
                });
            let workspace_key = SessionMetadataReader::non_blank_str(row[3].as_deref());
            let workspace_path = SessionMetadataReader::non_blank_str(row[4].as_deref());
            let root_path = SessionMetadataReader::non_blank_str(row[5].as_deref());
            let effective_path = root_path.clone().or_else(|| workspace_path.clone());
            let project_name = effective_path
                .as_deref()
                .and_then(SessionMetadataReader::project_name_from_path);
            let record = SessionRecord {
                title,
                project_name,
                prompt_snippet: None,
                summary: None,
                workspace_path: effective_path,
            };
            if let Some(ref tid) = task_id {
                index.register(Some(tid), None, None, record.clone(), true, true, false);
                if let Some(uuid) = SessionMetadataReader::extract_embedded_uuid(tid) {
                    if ClientSessionIndex::exact_key(tid) != uuid {
                        index.register(Some(&uuid), None, None, record.clone(), true, false, false);
                    }
                }
            }
            if let Some(ref wk) = workspace_key {
                index.register(Some(wk), None, None, record.clone(), true, false, false);
            }
            if let Some(ref wp) = workspace_path {
                index.register(None, Some(wp), None, record, true, true, false);
            }
        }

        let project_rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
            db,
            "SELECT project_id, SUBSTR(name, 1, 256) FROM projects LIMIT 5000",
            2,
            5000,
            is_cancelled,
        );
        for row in project_rows {
            let (Some(proj_id), Some(proj_name)) = (
                SessionMetadataReader::non_blank_str(row[0].as_deref()),
                row[1]
                    .as_deref()
                    .and_then(SessionMetadataReader::sanitize_database_title),
            ) else {
                continue;
            };
            index.register(
                Some(&proj_id),
                None,
                None,
                SessionRecord {
                    project_name: Some(proj_name),
                    ..Default::default()
                },
                true,
                true,
                false,
            );
        }
    });
}

// MARK: - OpenCode

fn load_opencode_index(
    reader: &SessionMetadataReader,
    index: &mut ClientSessionIndex,
    home_directory: &Path,
    is_cancelled: &dyn Fn() -> bool,
) {
    let db_path = home_directory.join(".local/share/opencode/opencode.db");
    ReadOnlySQLiteReader::with_read_only_database(&db_path, reader.platform_ref(), |db| {
        let mut rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
            db,
            &format!(
                "SELECT id, SUBSTR(title, 1, 256), directory, path, slug FROM session_v2 LIMIT {}",
                ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
            ),
            5,
            ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
            is_cancelled,
        );
        if rows.is_empty() {
            rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
                db,
                &format!(
                    "SELECT id, SUBSTR(title, 1, 256), directory, NULL, NULL FROM session LIMIT {}",
                    ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
                ),
                5,
                ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
                is_cancelled,
            );
        }
        for row in rows {
            let Some(id) = SessionMetadataReader::non_blank_str(row[0].as_deref()) else {
                continue;
            };
            let title = row[1]
                .as_deref()
                .and_then(SessionMetadataReader::sanitize_database_title);
            let dir_only = SessionMetadataReader::non_blank_str(row[2].as_deref());
            let dir_path = dir_only
                .clone()
                .or_else(|| SessionMetadataReader::non_blank_str(row[3].as_deref()));
            let project_name = dir_path
                .as_deref()
                .and_then(SessionMetadataReader::project_name_from_path);
            let record = SessionRecord {
                title,
                project_name,
                prompt_snippet: None,
                summary: None,
                workspace_path: dir_only,
            };
            index.register(
                Some(&id),
                dir_path.as_deref(),
                None,
                record.clone(),
                true,
                true,
                false,
            );
            if let Some(slug) = SessionMetadataReader::non_blank_str(row[4].as_deref()) {
                index.register(Some(&slug), None, None, record, true, false, false);
            }
        }
    });
}

fn read_opencode_session_directory(
    reader: &SessionMetadataReader,
    dir_path: &Path,
    session_index: &ClientSessionIndex,
) -> Option<SessionItemMetadata> {
    let children =
        SessionMetadataReader::list_directory_entries(dir_path, true, reader.platform_ref())?;
    let json_files: Vec<PathBuf> = children
        .into_iter()
        .filter(|p| {
            PlatformPath::path_extension(&file_name_str(p)).eq_ignore_ascii_case("json")
        })
        .collect();
    if json_files.is_empty() {
        return None;
    }

    if json_files.len() == 1 {
        let preview = reader.read_json_session_metadata(&json_files[0]);
        let indexed = preview
            .session_id
            .as_deref()
            .and_then(|id| session_index.lookup(id));
        let title = preview
            .title
            .or_else(|| indexed.and_then(SessionRecord::best_title).map(ToString::to_string));
        let project_name = preview
            .project_name
            .or_else(|| indexed.and_then(|r| r.project_name.clone()));
        if title.is_none() && project_name.is_none() && preview.session_id.is_none() {
            return None;
        }
        let joined = join_non_empty(&[project_name.as_deref(), title.as_deref()], " · ");
        let display_name = if joined.is_empty() {
            file_name_str(dir_path)
        } else {
            joined
        };
        return Some(SessionItemMetadata {
            display_name,
            title: title.clone(),
            project_name: project_name.clone(),
            resolved_record: Some(SessionRecord {
                title,
                project_name,
                prompt_snippet: None,
                summary: None,
                workspace_path: preview.workspace_path,
            }),
            resolved_session_id: preview.session_id,
            ..Default::default()
        });
    }

    let mut latest_title: Option<String> = None;
    let mut project_name: Option<String> = None;
    for file in json_files.iter().take(8) {
        let preview = reader.read_json_session_metadata(file);
        if project_name.is_none() {
            project_name = preview.project_name;
        }
        if latest_title.is_none() {
            latest_title = preview.title.or_else(|| {
                preview
                    .session_id
                    .as_deref()
                    .and_then(|id| session_index.lookup(id))
                    .and_then(SessionRecord::best_title)
                    .map(ToString::to_string)
            });
        }
        if project_name.is_some() && latest_title.is_some() {
            break;
        }
    }

    if project_name.is_none() && latest_title.is_none() {
        return None;
    }
    let summary_part = match latest_title {
        Some(ref t) => format!("{t} 等 {} 条会话", json_files.len()),
        None => format!("{} 条会话", json_files.len()),
    };
    let display_name = join_non_empty(
        &[project_name.as_deref(), Some(summary_part.as_str())],
        " · ",
    );
    Some(SessionItemMetadata {
        display_name,
        title: latest_title,
        project_name,
        ..Default::default()
    })
}

// MARK: - Gemini / Antigravity

fn load_antigravity_index(
    reader: &SessionMetadataReader,
    index: &mut ClientSessionIndex,
    home_directory: &Path,
    is_cancelled: &dyn Fn() -> bool,
) {
    let db_paths = [
        home_directory.join(".gemini/antigravity/conversation_summaries.db"),
        home_directory.join(".gemini/antigravity-cli/conversation_summaries.db"),
    ];
    for db_path in db_paths {
        ReadOnlySQLiteReader::with_read_only_database(&db_path, reader.platform_ref(), |db| {
            let summary_rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
                db,
                &format!(
                    "SELECT conversation_id, SUBSTR(title, 1, 256), SUBSTR(preview, 1, 256), SUBSTR(workspace_uris, 1, 1024), project_id FROM conversation_summaries LIMIT {}",
                    ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
                ),
                5,
                ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
                is_cancelled,
            );
            for row in summary_rows {
                let Some(conv_id) = SessionMetadataReader::non_blank_str(row[0].as_deref()) else {
                    continue;
                };
                let title = row[1]
                    .as_deref()
                    .and_then(SessionMetadataReader::sanitize_database_title);
                let preview = row[2]
                    .as_deref()
                    .and_then(SessionMetadataReader::sanitize_database_title);
                let (ws_project, ws_path, ws_conflict) =
                    SessionMetadataReader::parse_workspace_uris(row[3].as_deref());
                let project_name = ws_project.or_else(|| {
                    SessionMetadataReader::non_blank_str(row[4].as_deref())
                        .and_then(|tok| SessionMetadataReader::readable_project_token(&tok))
                });
                let record = SessionRecord {
                    title,
                    project_name,
                    prompt_snippet: preview,
                    summary: None,
                    workspace_path: ws_path,
                };
                index.register(Some(&conv_id), None, None, record, true, true, ws_conflict);
            }

            let fts_rows = ReadOnlySQLiteReader::query_string_rows_cancellable(
                db,
                &format!(
                    "SELECT conversation_id, SUBSTR(title, 1, 256), SUBSTR(workspace, 1, 256), SUBSTR(project, 1, 256), SUBSTR(user_body, 1, 256) FROM conversations_fts LIMIT {}",
                    ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT
                ),
                5,
                ReadOnlySQLiteReader::DEFAULT_ROW_LIMIT,
                is_cancelled,
            );
            for row in fts_rows {
                let Some(conv_id) = SessionMetadataReader::non_blank_str(row[0].as_deref()) else {
                    continue;
                };
                let title = row[1]
                    .as_deref()
                    .and_then(SessionMetadataReader::sanitize_database_title);
                let project = SessionMetadataReader::non_blank_str(row[3].as_deref())
                    .and_then(|p| SessionMetadataReader::project_name_from_path(&p))
                    .or_else(|| {
                        SessionMetadataReader::non_blank_str(row[2].as_deref())
                            .and_then(|p| SessionMetadataReader::project_name_from_path(&p))
                    });
                let user_snippet = row[4]
                    .as_deref()
                    .and_then(|s| SessionMetadataReader::sanitize_prompt_snippet(s, None));
                let record = SessionRecord {
                    title,
                    project_name: project,
                    prompt_snippet: user_snippet,
                    summary: None,
                    workspace_path: None,
                };
                index.register(Some(&conv_id), None, None, record, true, true, false);
            }
        });
    }
}

fn read_gemini_tmp_metadata(
    reader: &SessionMetadataReader,
    dir_path: &Path,
    rule_explanation: &str,
) -> Option<SessionItemMetadata> {
    let mut project_name: Option<String> = None;
    let project_root_file = dir_path.join(".project_root");
    if let Some(data) =
        SessionMetadataReader::read_bounded_regular_file(&project_root_file, 4096, reader.platform_ref())
    {
        let text = String::from_utf8_lossy(&data);
        if let Some(root_path) = SessionMetadataReader::non_blank_str(Some(&text)) {
            project_name = SessionMetadataReader::project_name_from_path(&root_path);
        }
    }

    let chats_dir = dir_path.join("chats");
    let mut session_title: Option<String> = None;
    let mut session_snippet: Option<String> = None;
    if let Some(chat_files) =
        SessionMetadataReader::list_directory_entries(&chats_dir, true, reader.platform_ref())
    {
        for file in chat_files
            .into_iter()
            .filter(|p| {
                PlatformPath::path_extension(&file_name_str(p)).eq_ignore_ascii_case("json")
            })
            .take(4)
        {
            let preview = reader.read_json_session_metadata(&file);
            if session_title.is_none() {
                session_title = preview.title;
            }
            if session_snippet.is_none() {
                session_snippet = preview.prompt_snippet.or(preview.summary);
            }
            if project_name.is_none() {
                project_name = preview.project_name;
            }
            if session_title.is_some() || session_snippet.is_some() {
                break;
            }
        }
    }

    if let Some(best) = session_title.or(session_snippet) {
        let joined = join_non_empty(&[project_name.as_deref(), Some(best.as_str())], " · ");
        return Some(SessionItemMetadata {
            display_name: format!("临时会话 · {joined}"),
            title: Some(best),
            project_name,
            safety_note_override: Some(rule_explanation.to_string()),
            ..Default::default()
        });
    }
    if let Some(proj) = project_name {
        return Some(SessionItemMetadata {
            display_name: format!("临时会话 · {proj}"),
            project_name: Some(proj),
            safety_note_override: Some(rule_explanation.to_string()),
            ..Default::default()
        });
    }
    None
}

// MARK: - Copilot

fn read_copilot_session_directory(
    reader: &SessionMetadataReader,
    dir_path: &Path,
) -> Option<SessionItemMetadata> {
    let mut title: Option<String> = None;
    let mut project_name: Option<String> = None;
    let mut workspace_path: Option<String> = None;

    let yaml_path = dir_path.join("workspace.yaml");
    if let Some(data) =
        SessionMetadataReader::read_bounded_regular_file(&yaml_path, 16_384, reader.platform_ref())
    {
        let text = String::from_utf8_lossy(&data);
        for raw_line in text.lines() {
            let line = raw_line.trim_matches(|c| c == ' ' || c == '\t');
            if title.is_none() {
                if let Some(rest) = line.strip_prefix("summary:") {
                    title = clean_yaml_value(rest);
                }
            }
            if project_name.is_none() {
                if let Some(rest) = line.strip_prefix("cwd:") {
                    if let Some(cwd) = clean_yaml_value(rest) {
                        project_name = SessionMetadataReader::project_name_from_path(&cwd);
                        workspace_path = Some(cwd);
                    }
                }
            }
        }
    }

    let events_path = dir_path.join("events.jsonl");
    let mut snippet: Option<String> = None;
    if (title.is_none() || project_name.is_none()) && events_path.exists() {
        let preview = reader.read_jsonl_preview(&events_path, None);
        if title.is_none() {
            title = preview.title;
        }
        snippet = preview.summary.or(preview.prompt_snippet);
        if project_name.is_none() {
            project_name = preview.project_name;
        }
        if workspace_path.is_none() {
            workspace_path = preview.workspace_path;
        }
    }

    let best = title.as_deref().or(snippet.as_deref());
    if best.is_none() && project_name.is_none() {
        return None;
    }
    let dir_name = file_name_str(dir_path);
    let fallback_label = format!(
        "Copilot 会话 ({})",
        SessionMetadataReader::extract_short_identifier(&dir_name)
    );
    let display_name = join_non_empty(
        &[
            project_name.as_deref(),
            Some(best.unwrap_or(&fallback_label)),
        ],
        " · ",
    );
    let record = SessionRecord {
        title: title.clone(),
        project_name: project_name.clone(),
        prompt_snippet: snippet,
        summary: None,
        workspace_path,
    };
    Some(SessionItemMetadata {
        display_name,
        title,
        project_name,
        resolved_record: Some(record),
        ..Default::default()
    })
}

fn clean_yaml_value(raw: &str) -> Option<String> {
    let mut val = raw.trim();
    if val.len() >= 2
        && ((val.starts_with('"') && val.ends_with('"'))
            || (val.starts_with('\'') && val.ends_with('\'')))
    {
        val = &val[1..val.len() - 1];
    }
    let trimmed = val.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

// MARK: - Jan

fn read_jan_thread_directory(
    reader: &SessionMetadataReader,
    dir_path: &Path,
) -> Option<SessionItemMetadata> {
    let thread_json = dir_path.join("thread.json");
    let mut title: Option<String> = None;
    if let Some(data) = SessionMetadataReader::read_bounded_regular_file(
        &thread_json,
        SessionMetadataReader::MAX_SMALL_JSON_BYTES,
        reader.platform_ref(),
    ) {
        if let Some(json) = SessionMetadataReader::parse_json(&data) {
            title = SessionMetadataReader::non_blank(json.get("title")).or_else(|| {
                json.get("metadata")
                    .and_then(Value::as_object)
                    .and_then(|m| SessionMetadataReader::non_blank(m.get("title")))
            });
        }
    }

    let mut snippet: Option<String> = None;
    let messages_jsonl = dir_path.join("messages.jsonl");
    if title.is_none() && messages_jsonl.exists() {
        let preview = reader.read_jsonl_preview(&messages_jsonl, None);
        title = preview.title;
        snippet = preview.summary.or(preview.prompt_snippet);
    }

    let best = title.clone().or_else(|| snippet.clone())?;
    let record = SessionRecord {
        title: title.clone(),
        project_name: None,
        prompt_snippet: snippet,
        summary: None,
        workspace_path: None,
    };
    Some(SessionItemMetadata {
        display_name: best,
        title,
        resolved_record: Some(record),
        resolved_session_id: Some(file_name_str(dir_path)),
        ..Default::default()
    })
}
