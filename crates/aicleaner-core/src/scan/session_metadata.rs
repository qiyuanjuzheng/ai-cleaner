use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value};

use crate::models::{GitWorktreeInfo, LocalizedMessage, ScanCategory, SessionProjectEvidence};
use crate::platform::{FileKind, HostPlatformAdapter, PlatformAdapter, PlatformPath, ReadOnlyFileReader};
use crate::readers::ZstandardDecoder;
use crate::rules::{
    BuiltInCatalog, PromptExtractionRule, ScanRule, SessionArtifactKind, SessionDirectoryKind,
    SessionMetadataRule,
};
use crate::safety::SafetyGuard;
use crate::scan::project::SessionProjectID;
use crate::scan::session_adapters;

/// 聊天会话元数据轻量预览（严格只读，仅读取文件头尾或压缩流头部的有限字节）。
/// 1:1 port of Swift `SessionPreview`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionPreview {
    pub project_name: Option<String>,
    pub prompt_snippet: Option<String>,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub session_id: Option<String>,
    pub workspace_path: Option<String>,
    pub parent_session_id: Option<String>,
}

/// 同一扫描周期内聚合的会话元数据条目，用于向压缩归档、图片缓存、回滚快照、调试日志等关联产物反查标题。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionRecord {
    pub title: Option<String>,
    pub project_name: Option<String>,
    pub prompt_snippet: Option<String>,
    pub summary: Option<String>,
    pub workspace_path: Option<String>,
}

impl SessionRecord {
    pub fn best_title(&self) -> Option<&str> {
        self.title
            .as_deref()
            .or(self.summary.as_deref())
            .or(self.prompt_snippet.as_deref())
    }

    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.project_name.is_none()
            && self.prompt_snippet.is_none()
            && self.summary.is_none()
            && self.workspace_path.is_none()
    }

    pub fn merge_fallback(&mut self, other: &Self) {
        if self.title.is_none() {
            self.title = other.title.clone();
        }
        if self.project_name.is_none() {
            self.project_name = other.project_name.clone();
        }
        if self.prompt_snippet.is_none() {
            self.prompt_snippet = other.prompt_snippet.clone();
        }
        if self.summary.is_none() {
            self.summary = other.summary.clone();
        }
        if self.workspace_path.is_none() {
            self.workspace_path = other.workspace_path.clone();
        }
    }
}

/// 单款 AI 客户端在一次扫描周期内维护的会话元数据索引。
#[derive(Debug, Clone, Default)]
pub struct ClientSessionIndex {
    exact_projects: HashMap<String, SessionProjectEvidence>,
    scanned_projects: HashMap<String, SessionProjectEvidence>,
    pub by_session_id: HashMap<String, SessionRecord>,
    pub by_workspace_path: HashMap<String, SessionRecord>,
    pub by_workspace_folder_name: HashMap<String, SessionRecord>,
}

impl ClientSessionIndex {
    pub fn new() -> Self {
        Self::default()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register(
        &mut self,
        session_id: Option<&str>,
        workspace_path: Option<&str>,
        folder_name: Option<&str>,
        record: SessionRecord,
        prefer_existing: bool,
        is_exact_id: bool,
        project_conflict: bool,
    ) {
        if is_exact_id {
            if let Some(raw_id) = session_id {
                let key = Self::exact_key(raw_id);
                let evidence = if project_conflict {
                    Some(SessionProjectEvidence::Conflict)
                } else {
                    SessionProjectEvidence::workspace_path(record.workspace_path.as_deref(), None)
                        .map(SessionProjectEvidence::ExactIndex)
                };
                if let Some(ev) = evidence {
                    let merged = SessionProjectEvidence::merging(
                        self.exact_projects.get(&key),
                        Some(&ev),
                    );
                    if let Some(m) = merged {
                        self.exact_projects.insert(key, m);
                    }
                }
            }
        }
        if record.is_empty() {
            return;
        }

        if let Some(raw_id) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
            let key = raw_id.to_lowercase();
            Self::merge_entry(key, &mut self.by_session_id, &record, prefer_existing);
        }

        if let Some(raw_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
            let normalized = PlatformPath::normalize(raw_path).to_lowercase();
            Self::merge_entry(normalized, &mut self.by_workspace_path, &record, prefer_existing);

            let last = PlatformPath::last_path_component(raw_path).to_lowercase();
            if !last.is_empty() && last != "/" {
                Self::merge_entry(
                    last,
                    &mut self.by_workspace_folder_name,
                    &record,
                    prefer_existing,
                );
            }
        }

        if let Some(raw_folder) = folder_name.map(str::trim).filter(|s| !s.is_empty()) {
            Self::merge_entry(
                raw_folder.to_lowercase(),
                &mut self.by_workspace_folder_name,
                &record,
                prefer_existing,
            );
        }
    }

    pub fn exact_key(id: &str) -> String {
        if is_uuid_string(id) {
            id.to_lowercase()
        } else {
            id.to_string()
        }
    }

    pub fn exact_project(
        &self,
        session_id: &str,
        including_scanned: bool,
    ) -> Option<SessionProjectEvidence> {
        let key = Self::exact_key(session_id);
        let second = if including_scanned {
            self.scanned_projects.get(&key)
        } else {
            None
        };
        SessionProjectEvidence::merging(self.exact_projects.get(&key), second)
    }

    pub fn register_scanned_session(&mut self, metadata: &SessionItemMetadata) {
        if let Some(ref record) = metadata.resolved_record {
            self.register(
                metadata.resolved_session_id.as_deref(),
                record.workspace_path.as_deref(),
                None,
                record.clone(),
                true,
                false,
                false,
            );
        }
        if !metadata.is_session_artifact {
            if let (Some(ref id), Some(ref evidence)) =
                (&metadata.exact_session_id, &metadata.project_evidence)
            {
                let merged = SessionProjectEvidence::merging(
                    self.scanned_projects.get(id),
                    Some(evidence),
                );
                if let Some(m) = merged {
                    self.scanned_projects.insert(id.clone(), m);
                }
            }
        }
    }

    pub fn lookup(&self, session_id: &str) -> Option<&SessionRecord> {
        let key = session_id.trim().to_lowercase();
        if key.is_empty() {
            return None;
        }
        self.by_session_id.get(&key)
    }

    pub fn workspace_paths(&self) -> HashSet<String> {
        let mut out = HashSet::new();
        for rec in self.by_session_id.values().chain(self.by_workspace_path.values()) {
            if let Some(ref p) = rec.workspace_path {
                out.insert(p.clone());
            }
        }
        out
    }

    pub fn lookup_workspace_path(&self, workspace_path: &Path) -> Option<&SessionRecord> {
        let normalized = PlatformPath::normalize_path(workspace_path).to_lowercase();
        if let Some(exact) = self.by_workspace_path.get(&normalized) {
            return Some(exact);
        }
        let folder = PlatformPath::last_path_component(&normalized).to_lowercase();
        self.by_workspace_folder_name.get(&folder)
    }

    fn merge_entry(
        key: String,
        dict: &mut HashMap<String, SessionRecord>,
        record: &SessionRecord,
        prefer_existing: bool,
    ) {
        if let Some(existing) = dict.get_mut(&key) {
            if prefer_existing {
                existing.merge_fallback(record);
            } else {
                let mut incoming = record.clone();
                incoming.merge_fallback(existing);
                *existing = incoming;
            }
        } else {
            dict.insert(key, record.clone());
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionItemMetadata {
    pub display_name: String,
    pub title: Option<String>,
    pub project_name: Option<String>,
    pub safety_note_override: Option<String>,
    pub safety_note_override_message: Option<LocalizedMessage>,
    pub resolved_record: Option<SessionRecord>,
    pub resolved_session_id: Option<String>,
    pub exact_session_id: Option<String>,
    pub project_evidence: Option<SessionProjectEvidence>,
    pub is_session_artifact: bool,
}

impl SessionItemMetadata {
    pub fn display_only(display_name: impl Into<String>) -> Self {
        Self {
            display_name: display_name.into(),
            ..Default::default()
        }
    }

    pub fn applying_ownership(
        mut self,
        named_id: Option<&str>,
        reported_id: Option<&str>,
        workspace_path: Option<&str>,
        index: &ClientSessionIndex,
        is_artifact: bool,
    ) -> Self {
        self.is_session_artifact = is_artifact;
        let named = named_id.map(ClientSessionIndex::exact_key);
        let reported = reported_id.map(ClientSessionIndex::exact_key);
        if let (Some(ref n), Some(ref r)) = (&named, &reported) {
            if n != r {
                self.project_evidence = Some(SessionProjectEvidence::Conflict);
                return self;
            }
        }
        let exact = named.or(reported);
        self.exact_session_id = exact.clone();
        let direct = SessionProjectEvidence::workspace_path(workspace_path, None)
            .map(SessionProjectEvidence::Reported);
        let indexed = exact
            .as_deref()
            .and_then(|id| index.exact_project(id, is_artifact));
        self.project_evidence = SessionProjectEvidence::merging(direct.as_ref(), indexed.as_ref());
        self
    }
}

/// 面向各 AI 客户端本地聊天会话与关联产物的轻量只读摘要解析器（1:1 port of Swift `SessionMetadataReader`）。
#[derive(Clone)]
pub struct SessionMetadataReader {
    pub(crate) platform: Option<Arc<dyn PlatformAdapter>>,
}

impl SessionMetadataReader {
    pub(crate) const HEAD_CHUNK_BYTES: usize = 65_536;
    const MAX_HEAD_BYTES: usize = 262_144;
    const MAX_TAIL_BYTES: usize = 65_536;
    const MAX_COMPRESSED_READ_BYTES: usize = 524_288;
    const MAX_DECOMPRESSED_BYTES: usize = 524_288;
    pub(crate) const MAX_SMALL_JSON_BYTES: usize = 131_072;
    const MAX_LINES_TO_SCAN: usize = 80;
    const MAX_SNIPPET_CHARACTERS: usize = 42;
    pub(crate) const MAX_SANITIZED_TITLE_CHARACTERS: usize = 120;

    pub fn new(platform: Option<Arc<dyn PlatformAdapter>>) -> Self {
        Self { platform }
    }

    pub fn default_host() -> Self {
        Self { platform: None }
    }

    pub(crate) fn platform_ref(&self) -> Option<&dyn PlatformAdapter> {
        self.platform.as_deref()
    }

    // MARK: - Client-Level Static Index Loading

    pub fn load_client_session_index(
        &self,
        adapter: Option<&str>,
        home_directory: &Path,
        safety_guard: &SafetyGuard,
        is_cancelled: &dyn Fn() -> bool,
    ) -> ClientSessionIndex {
        let mut index = ClientSessionIndex::new();
        if let Some(name) = adapter {
            session_adapters::run_index_adapter(
                self,
                name,
                &mut index,
                home_directory,
                safety_guard,
                is_cancelled,
            );
        }
        index
    }

    // MARK: - Project Sessions (`projectSessions` mode)

    pub fn build_project_session_display_name(
        &self,
        item_path: &Path,
        project_folder_name: &str,
        is_directory: bool,
    ) -> String {
        self.project_session_metadata(
            item_path,
            project_folder_name,
            is_directory,
            &ClientSessionIndex::new(),
        )
        .display_name
    }

    pub fn project_session_metadata(
        &self,
        item_path: &Path,
        project_folder_name: &str,
        is_directory: bool,
        session_index: &ClientSessionIndex,
    ) -> SessionItemMetadata {
        let entry_name = file_name_str(item_path);
        let lower_name = entry_name.to_lowercase();
        let is_rollback_log = !is_directory && lower_name.ends_with(".file-rollback.ndjson");
        let session_id = Self::extract_session_identifier(&entry_name, is_directory);
        let named_id = Self::exact_session_identifier(&entry_name, is_directory);

        let mut preview = SessionPreview::default();
        let mut is_primary_session_dir = false;
        let mut has_sibling_session = false;

        if !is_directory && Self::is_jsonl_or_compressed_jsonl(&lower_name) {
            preview = self.read_jsonl_preview(item_path, None);
        } else if is_rollback_log {
            if let Some(stem) = strip_suffix_ignore_ascii_case(&entry_name, ".file-rollback.ndjson")
            {
                if let Some(parent) = item_path.parent() {
                    let sibling_jsonl = parent.join(format!("{stem}.jsonl"));
                    if sibling_jsonl.exists() {
                        preview = self.read_jsonl_preview(&sibling_jsonl, None);
                    }
                }
            }
        } else if is_directory {
            if let Some(embedded) = Self::find_embedded_session_file(item_path, self.platform_ref())
            {
                preview = self.read_jsonl_preview(&embedded, None);
                is_primary_session_dir = true;
            } else if let Some(parent) = item_path.parent() {
                let sibling_jsonl = parent.join(format!("{entry_name}.jsonl"));
                if sibling_jsonl.exists() {
                    preview = self.read_jsonl_preview(&sibling_jsonl, None);
                    has_sibling_session = true;
                }
            }
        }

        let effective_session_id = preview.session_id.clone().or(session_id);
        let indexed = effective_session_id
            .as_deref()
            .and_then(|id| session_index.lookup(id));

        let project_label = preview
            .project_name
            .clone()
            .or_else(|| indexed.and_then(|r| r.project_name.clone()))
            .or_else(|| Self::decode_encoded_project_name(project_folder_name));

        let raw_title = preview
            .title
            .clone()
            .or_else(|| indexed.and_then(|r| r.title.clone()));
        let raw_summary = preview
            .summary
            .clone()
            .or_else(|| indexed.and_then(|r| r.summary.clone()));
        let raw_prompt = preview
            .prompt_snippet
            .clone()
            .or_else(|| indexed.and_then(|r| r.prompt_snippet.clone()));
        let best_snippet = raw_summary.clone().or_else(|| raw_prompt.clone());

        let mut record = SessionRecord {
            title: raw_title.clone(),
            project_name: project_label.clone(),
            prompt_snippet: raw_prompt,
            summary: raw_summary,
            workspace_path: preview
                .workspace_path
                .clone()
                .or_else(|| indexed.and_then(|r| r.workspace_path.clone())),
        };
        if let Some(idx_rec) = indexed {
            record.merge_fallback(idx_rec);
        }

        let stem_no_ext = PlatformPath::deleting_path_extension(&entry_name);
        let short_id = Self::extract_short_identifier(
            effective_session_id.as_deref().unwrap_or(&stem_no_ext),
        );
        let is_companion_dir = is_directory && !is_primary_session_dir;
        let is_companion = is_rollback_log || is_companion_dir;
        let suffix = if is_rollback_log {
            "（文件回滚记录）"
        } else {
            "（子代理/产物）"
        };
        let fallback = if is_rollback_log {
            "文件回滚记录"
        } else if is_companion_dir {
            "会话子代理/产物"
        } else {
            "会话记录"
        };
        let label = if is_companion {
            if let Some(lead) = raw_title.as_deref().or(best_snippet.as_deref()) {
                format!("{lead}{suffix}")
            } else {
                format!("{fallback} ({short_id})")
            }
        } else {
            best_snippet.unwrap_or_else(|| format!("{fallback} ({short_id})"))
        };

        let display_name = join_non_empty(&[project_label.as_deref(), Some(label.as_str())], " · ");
        let display = SessionItemMetadata {
            display_name,
            title: if is_companion {
                raw_title.map(|t| format!("{t}{suffix}"))
            } else {
                raw_title
            },
            project_name: project_label,
            resolved_record: Some(record),
            resolved_session_id: effective_session_id,
            ..Default::default()
        };

        if is_companion && named_id.is_none() {
            let mut display_only = display;
            display_only.is_session_artifact = is_rollback_log;
            return display_only;
        }
        let indexed_project = named_id
            .as_deref()
            .and_then(|id| session_index.exact_project(id, true));
        display.applying_ownership(
            named_id.as_deref(),
            preview.session_id.as_deref(),
            preview.workspace_path.as_deref(),
            session_index,
            is_rollback_log || (is_companion_dir && (has_sibling_session || indexed_project.is_some())),
        )
    }

    // MARK: - Codex Rollout & Flat Sessions

    pub fn build_rollout_session_display_name(&self, file_path: &Path) -> String {
        self.rollout_session_metadata(file_path, &ClientSessionIndex::new(), None)
            .display_name
    }

    pub fn rollout_session_metadata(
        &self,
        file_path: &Path,
        session_index: &ClientSessionIndex,
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> SessionItemMetadata {
        let file_name = file_name_str(file_path);
        let lower_name = file_name.to_lowercase();
        let (date_text, short_id, parsed_uuid) = Self::parse_codex_rollout_name(&file_name);
        let is_compressed = lower_name.ends_with(".zst") || lower_name.ends_with(".zstd");
        let session_id_string = parsed_uuid.map(|u| u.to_lowercase());
        let indexed = session_id_string
            .as_deref()
            .and_then(|id| session_index.lookup(id));

        let preview = if Self::is_jsonl_or_compressed_jsonl(&lower_name) {
            self.read_jsonl_preview(file_path, prompt_extraction)
        } else {
            SessionPreview::default()
        };

        let parent_indexed = preview
            .parent_session_id
            .as_deref()
            .and_then(|id| session_index.lookup(id));
        let inherited_subagent_title = parent_indexed
            .and_then(SessionRecord::best_title)
            .map(Self::format_subagent_title);

        let resolved_project = preview
            .project_name
            .clone()
            .or_else(|| indexed.and_then(|r| r.project_name.clone()))
            .or_else(|| parent_indexed.and_then(|r| r.project_name.clone()));
        let resolved_title = indexed
            .and_then(|r| r.title.clone())
            .or_else(|| preview.title.clone())
            .or(inherited_subagent_title);
        let resolved_snippet = preview
            .summary
            .clone()
            .or_else(|| preview.prompt_snippet.clone())
            .or_else(|| indexed.and_then(|r| r.summary.clone()))
            .or_else(|| indexed.and_then(|r| r.prompt_snippet.clone()));

        let name = if let Some(ref snippet) = resolved_snippet {
            join_non_empty(
                &[
                    resolved_project.as_deref().or(date_text.as_deref()),
                    Some(snippet.as_str()),
                ],
                " · ",
            )
        } else if let Some(ref project) = resolved_project {
            format!(
                "{project} · {} ({short_id})",
                date_text.as_deref().unwrap_or("会话记录")
            )
        } else if let Some(ref date) = date_text {
            let kind = if is_compressed {
                "压缩会话归档"
            } else {
                "会话记录"
            };
            format!("{date} · {kind} ({short_id})")
        } else {
            file_name
        };

        let record = SessionRecord {
            title: resolved_title.clone(),
            project_name: resolved_project.clone(),
            prompt_snippet: preview
                .prompt_snippet
                .clone()
                .or_else(|| indexed.and_then(|r| r.prompt_snippet.clone())),
            summary: preview
                .summary
                .clone()
                .or_else(|| indexed.and_then(|r| r.summary.clone())),
            workspace_path: preview
                .workspace_path
                .clone()
                .or_else(|| indexed.and_then(|r| r.workspace_path.clone()))
                .or_else(|| parent_indexed.and_then(|r| r.workspace_path.clone())),
        };

        SessionItemMetadata {
            display_name: name,
            title: resolved_title,
            project_name: resolved_project,
            resolved_record: Some(record),
            resolved_session_id: session_id_string.clone().or_else(|| preview.session_id.clone()),
            ..Default::default()
        }
        .applying_ownership(
            session_id_string.as_deref(),
            preview.session_id.as_deref(),
            preview.workspace_path.as_deref(),
            session_index,
            false,
        )
    }

    pub fn build_flat_session_display_name(&self, item_path: &Path, is_directory: bool) -> String {
        self.flat_session_metadata(
            item_path,
            is_directory,
            None,
            &ClientSessionIndex::new(),
            None,
        )
        .display_name
    }

    pub fn flat_session_metadata(
        &self,
        item_path: &Path,
        is_directory: bool,
        session_metadata: Option<&SessionMetadataRule>,
        session_index: &ClientSessionIndex,
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> SessionItemMetadata {
        let name = file_name_str(item_path);
        let lower_name = name.to_lowercase();

        // 1. Codex rollout 文件
        if !is_directory && name.starts_with("rollout-") {
            return self.rollout_session_metadata(item_path, session_index, prompt_extraction);
        }

        // 2. 常规或压缩 JSONL 文件
        if !is_directory && Self::is_jsonl_or_compressed_jsonl(&lower_name) {
            let preview = self.read_jsonl_preview(item_path, prompt_extraction);
            let session_id = preview
                .session_id
                .clone()
                .or_else(|| Self::extract_session_identifier(&name, false));
            let indexed = session_id.as_deref().and_then(|id| session_index.lookup(id));
            let project_name = preview
                .project_name
                .clone()
                .or_else(|| indexed.and_then(|r| r.project_name.clone()));
            let title = preview
                .title
                .clone()
                .or_else(|| indexed.and_then(|r| r.title.clone()));
            let snippet = preview
                .summary
                .clone()
                .or_else(|| preview.prompt_snippet.clone())
                .or_else(|| indexed.and_then(|r| r.summary.clone()))
                .or_else(|| indexed.and_then(|r| r.prompt_snippet.clone()));

            let display_name = if let Some(ref s) = snippet {
                join_non_empty(&[project_name.as_deref(), Some(s.as_str())], " · ")
            } else if let Some(ref t) = title {
                join_non_empty(&[project_name.as_deref(), Some(t.as_str())], " · ")
            } else {
                name.clone()
            };

            let record = SessionRecord {
                title: title.clone(),
                project_name: project_name.clone(),
                prompt_snippet: preview
                    .prompt_snippet
                    .clone()
                    .or_else(|| indexed.and_then(|r| r.prompt_snippet.clone())),
                summary: preview
                    .summary
                    .clone()
                    .or_else(|| indexed.and_then(|r| r.summary.clone())),
                workspace_path: preview
                    .workspace_path
                    .clone()
                    .or_else(|| indexed.and_then(|r| r.workspace_path.clone())),
            };
            let named_id = Self::exact_session_identifier(&name, false);
            return SessionItemMetadata {
                display_name,
                title,
                project_name,
                resolved_record: Some(record),
                resolved_session_id: session_id,
                ..Default::default()
            }
            .applying_ownership(
                named_id.as_deref(),
                preview.session_id.as_deref(),
                preview.workspace_path.as_deref(),
                session_index,
                false,
            );
        }

        // 3. 单文件 JSON 会话
        if !is_directory && lower_name.ends_with(".json") {
            let preview = self.read_json_session_metadata(item_path);
            let session_id = preview
                .session_id
                .clone()
                .or_else(|| Self::extract_session_identifier(&name, false));
            let indexed = session_id.as_deref().and_then(|id| session_index.lookup(id));
            let project_name = preview
                .project_name
                .clone()
                .or_else(|| indexed.and_then(|r| r.project_name.clone()));
            let title = preview
                .title
                .clone()
                .or_else(|| indexed.and_then(|r| r.title.clone()));
            let snippet = preview
                .summary
                .clone()
                .or_else(|| preview.prompt_snippet.clone())
                .or_else(|| indexed.and_then(|r| r.summary.clone()))
                .or_else(|| indexed.and_then(|r| r.prompt_snippet.clone()));

            let record = SessionRecord {
                title: title.clone(),
                project_name: project_name.clone(),
                prompt_snippet: snippet.clone(),
                summary: None,
                workspace_path: preview
                    .workspace_path
                    .clone()
                    .or_else(|| indexed.and_then(|r| r.workspace_path.clone())),
            };
            let display_name = title
                .as_deref()
                .or(snippet.as_deref())
                .map(|lead| join_non_empty(&[project_name.as_deref(), Some(lead)], " · "))
                .unwrap_or_else(|| name.clone());
            let named_id = Self::exact_session_identifier(&name, false);
            return SessionItemMetadata {
                display_name,
                title,
                project_name,
                resolved_record: Some(record),
                resolved_session_id: session_id,
                ..Default::default()
            }
            .applying_ownership(
                named_id.as_deref(),
                preview.session_id.as_deref(),
                preview.workspace_path.as_deref(),
                session_index,
                false,
            );
        }

        // 4. Indexed opaque binary files (e.g. `.pb`)
        if !is_directory {
            if let Some(indexed_file) = session_metadata.and_then(|sm| sm.indexed_file.as_ref()) {
                if let Some(stem) = strip_suffix_ignore_ascii_case(&name, &indexed_file.suffix) {
                    if let Some(sid) = Self::extract_session_identifier(stem, false) {
                        if let Some(indexed) = session_index.lookup(&sid) {
                            if let Some(title) = indexed.best_title() {
                                return SessionItemMetadata {
                                    display_name: join_non_empty(
                                        &[indexed.project_name.as_deref(), Some(title)],
                                        " · ",
                                    ),
                                    title: Some(title.to_string()),
                                    project_name: indexed.project_name.clone(),
                                    resolved_record: Some(indexed.clone()),
                                    resolved_session_id: Some(sid),
                                    ..Default::default()
                                };
                            }
                        }
                    }
                    if is_uuid_string(stem) {
                        let short_id = Self::extract_short_identifier(stem);
                        return SessionItemMetadata::display_only(format!(
                            "{} ({short_id})",
                            indexed_file.unnamed_label
                        ));
                    }
                }
            }
        }

        // 5. 编码后的项目目录名（macOS/Linux `Users-...`/`-Users-...` 及 Windows `C--Users-...` / `E--...`）
        if is_directory && Self::is_encoded_project_folder_name(&name) {
            if let Some(decoded) = Self::decode_encoded_project_name(&name) {
                if !decoded.is_empty() {
                    return SessionItemMetadata {
                        display_name: format!("{decoded}（项目会话/缓存）"),
                        project_name: Some(decoded),
                        ..Default::default()
                    };
                }
            }
        }

        // 6. 目录型会话
        if is_directory {
            if let Some(dir_meta) =
                self.resolve_directory_session_metadata(item_path, session_metadata, session_index)
            {
                return dir_meta;
            }
        }

        SessionItemMetadata::display_only(name)
    }

    // MARK: - Session-Associated Non-Session Artifacts

    pub fn exact_artifact_ownership(
        &self,
        metadata: SessionItemMetadata,
        path: &Path,
        is_directory: bool,
        rule: &ScanRule,
        index: &ClientSessionIndex,
    ) -> SessionItemMetadata {
        let Some(ref sm) = rule.session_metadata else {
            return metadata;
        };
        if !sm.associates_exact_artifacts() {
            return metadata;
        }
        if sm.artifact == Some(SessionArtifactKind::DebugLog) {
            if is_directory
                || PlatformPath::path_extension(&file_name_str(path)).to_lowercase() != "txt"
            {
                return metadata;
            }
        } else if !is_directory {
            return metadata;
        }
        let stem = Self::strip_known_session_extensions(&file_name_str(path), is_directory);
        if !is_uuid_string(&stem) {
            return metadata;
        }
        metadata.applying_ownership(Some(&stem), None, None, index, true)
    }

    pub fn session_artifact_metadata(
        &self,
        item_path: &Path,
        is_directory: bool,
        rule: &ScanRule,
        file_count: usize,
        session_index: &ClientSessionIndex,
    ) -> SessionItemMetadata {
        let name = file_name_str(item_path);
        let candidate_id = Self::extract_session_identifier(&name, is_directory);
        let is_uuid_like = Self::is_uuid_named_entry(&name, is_directory);

        match rule.session_metadata.as_ref().and_then(|s| s.artifact) {
            Some(SessionArtifactKind::ImageCache) => {
                let count_desc = Self::describe_image_directory_count(
                    item_path,
                    file_count,
                    self.platform_ref(),
                );
                self.build_linked_artifact_metadata(
                    item_path,
                    "对话图片缓存",
                    &rule.explanation,
                    candidate_id.as_deref(),
                    is_uuid_like,
                    count_desc.as_deref(),
                    session_index,
                )
            }
            Some(SessionArtifactKind::FileSnapshot) => {
                let count_text = (file_count > 0).then(|| format!("{file_count} 个文件"));
                self.build_linked_artifact_metadata(
                    item_path,
                    "文件回滚快照",
                    &rule.explanation,
                    candidate_id.as_deref(),
                    is_uuid_like,
                    count_text.as_deref(),
                    session_index,
                )
            }
            Some(SessionArtifactKind::DebugLog) => self.build_linked_artifact_metadata(
                item_path,
                "调试日志",
                &rule.explanation,
                candidate_id.as_deref(),
                is_uuid_like,
                None,
                session_index,
            ),
            Some(SessionArtifactKind::TemporaryDirectory) => {
                if is_directory {
                    if let Some(adapter) = rule
                        .session_metadata
                        .as_ref()
                        .and_then(|s| s.artifact_adapter.as_deref())
                    {
                        if let Some(meta) = session_adapters::run_artifact_adapter(
                            self,
                            adapter,
                            item_path,
                            session_index,
                            &rule.explanation,
                        ) {
                            return meta;
                        }
                    }
                }
                if is_uuid_like {
                    let count_text = (file_count > 0).then(|| format!("{file_count} 个文件"));
                    return self.build_linked_artifact_metadata(
                        item_path,
                        "临时会话目录",
                        &rule.explanation,
                        candidate_id.as_deref(),
                        true,
                        count_text.as_deref(),
                        session_index,
                    );
                }
                SessionItemMetadata::display_only(name)
            }
            Some(SessionArtifactKind::Runtime) => {
                if let Some(ref cid) = candidate_id {
                    if let Some(record) = session_index.lookup(cid) {
                        if let Some(title) = record.best_title() {
                            let label = if rule.category == ScanCategory::Logs {
                                "运行日志"
                            } else {
                                "临时产物"
                            };
                            return SessionItemMetadata {
                                display_name: format!("{label} · {title}"),
                                title: Some(title.to_string()),
                                project_name: record.project_name.clone(),
                                resolved_record: Some(record.clone()),
                                resolved_session_id: Some(cid.clone()),
                                ..Default::default()
                            };
                        }
                    }
                }
                SessionItemMetadata::display_only(name)
            }
            None => {
                if let Some(ref cid) = candidate_id {
                    if let Some(record) = session_index.lookup(cid) {
                        if let Some(title) = record.best_title() {
                            let label = if rule.category == ScanCategory::Logs {
                                "会话日志"
                            } else {
                                "会话关联产物"
                            };
                            return SessionItemMetadata {
                                display_name: format!("{label} · {title}"),
                                title: Some(title.to_string()),
                                project_name: record.project_name.clone(),
                                resolved_record: Some(record.clone()),
                                resolved_session_id: Some(cid.clone()),
                                ..Default::default()
                            };
                        }
                    }
                }
                SessionItemMetadata::display_only(name)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_linked_artifact_metadata(
        &self,
        item_path: &Path,
        artifact_label: &str,
        rule_explanation: &str,
        candidate_id: Option<&str>,
        is_uuid_like: bool,
        count_description: Option<&str>,
        session_index: &ClientSessionIndex,
    ) -> SessionItemMetadata {
        let name = file_name_str(item_path);
        let count_prefix = count_description
            .map(|c| format!("共 {c} · "))
            .unwrap_or_default();

        if let Some(cid) = candidate_id {
            if let Some(record) = session_index.lookup(cid) {
                if let Some(best_title) = record.best_title() {
                    return SessionItemMetadata {
                        display_name: format!("{artifact_label} · {best_title}"),
                        title: Some(best_title.to_string()),
                        project_name: record.project_name.clone(),
                        safety_note_override: Some(format!("{count_prefix}{rule_explanation}")),
                        resolved_record: Some(record.clone()),
                        resolved_session_id: Some(cid.to_string()),
                        ..Default::default()
                    };
                }
                if let Some(ref project_name) = record.project_name {
                    let short_id = Self::extract_short_identifier(cid);
                    return SessionItemMetadata {
                        display_name: format!("{artifact_label} · {project_name} ({short_id})"),
                        project_name: Some(project_name.clone()),
                        safety_note_override: Some(format!("{count_prefix}{rule_explanation}")),
                        resolved_record: Some(record.clone()),
                        resolved_session_id: Some(cid.to_string()),
                        ..Default::default()
                    };
                }
            }
        }

        if is_uuid_like {
            let fallback_stem = PlatformPath::deleting_path_extension(&name);
            let short_id = Self::extract_short_identifier(candidate_id.unwrap_or(&fallback_stem));
            let display_name = match count_description {
                Some(desc) => format!("{artifact_label} · {desc} ({short_id})"),
                None => format!("{artifact_label} ({short_id})"),
            };
            return SessionItemMetadata {
                display_name,
                safety_note_override: Some(format!(
                    "未找到关联会话（可能已删除或归档）· {rule_explanation}"
                )),
                ..Default::default()
            };
        }

        SessionItemMetadata::display_only(name)
    }

    // MARK: - JSONL / Compressed JSONL Preview Reader

    pub fn read_jsonl_preview(
        &self,
        path: &Path,
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> SessionPreview {
        let lower_name = file_name_str(path).to_lowercase();
        if lower_name.ends_with(".zst") || lower_name.ends_with(".zstd") {
            return self.read_compressed_jsonl_preview(path, prompt_extraction);
        }

        let Some(mut handle) = Self::open_regular_file(path, self.platform_ref()) else {
            return SessionPreview::default();
        };

        let mut head_data: Vec<u8> = Vec::new();
        let mut acc = HeadAccumulator::default();
        let mut leftover_line: Vec<u8> = Vec::new();
        let mut reached_eof = false;

        while head_data.len() < Self::MAX_HEAD_BYTES {
            let Some(chunk) = handle.read_up_to(Self::HEAD_CHUNK_BYTES) else {
                reached_eof = true;
                break;
            };
            if chunk.is_empty() {
                reached_eof = true;
                break;
            }
            head_data.extend_from_slice(&chunk);

            let parts: Vec<&[u8]> = chunk.split(|&b| b == b'\n').collect();
            let last_idx = parts.len() - 1;
            for (idx, part) in parts.into_iter().enumerate() {
                let is_last = idx == last_idx;
                if idx == 0 {
                    leftover_line.extend_from_slice(part);
                    if !is_last {
                        let line = trim_cr(&leftover_line);
                        acc.process_head_line(line, prompt_extraction);
                        leftover_line.clear();
                    }
                } else if is_last {
                    leftover_line.clear();
                    leftover_line.extend_from_slice(part);
                } else {
                    acc.process_head_line(trim_cr(part), prompt_extraction);
                }
            }

            if chunk.len() < Self::HEAD_CHUNK_BYTES {
                reached_eof = true;
                break;
            }
            if (acc.project_name.is_some() && acc.snippet.is_some())
                || acc.scanned_lines >= Self::MAX_LINES_TO_SCAN
            {
                break;
            }
        }

        if !leftover_line.is_empty() && reached_eof {
            acc.process_head_line(trim_cr(&leftover_line), prompt_extraction);
        }

        if head_data.is_empty() {
            return SessionPreview::default();
        }

        let mut title_lines: Vec<Vec<u8>> = Vec::new();
        if !reached_eof {
            if Self::may_contain_title_marker(&head_data) {
                title_lines = Self::split_line_slices(&head_data);
            }
            if let Some(end) = handle.seek_to_end() {
                if end > head_data.len() as u64 {
                    let tail_len = (Self::MAX_TAIL_BYTES as u64).min(end);
                    let extra = if end > Self::MAX_TAIL_BYTES as u64 { 1 } else { 0 };
                    let offset = end - tail_len - extra;
                    if handle.seek_to_offset(offset) {
                        if let Some(tail) = handle.read_up_to(Self::MAX_TAIL_BYTES + 1) {
                            if Self::may_contain_title_marker(&tail) {
                                if end > Self::MAX_TAIL_BYTES as u64 {
                                    if let Some(first_nl) = tail.iter().position(|&b| b == b'\n') {
                                        title_lines.extend(Self::split_line_slices(
                                            &tail[first_nl + 1..],
                                        ));
                                    } else {
                                        title_lines.extend(Self::split_line_slices(&tail));
                                    }
                                } else {
                                    title_lines.extend(Self::split_line_slices(&tail));
                                }
                            }
                        }
                    }
                }
            }
        } else if Self::may_contain_title_marker(&head_data) {
            title_lines = Self::split_line_slices(&head_data);
        }

        let (tail_custom, tail_gen, tail_summary) = if title_lines.is_empty() {
            (None, None, None)
        } else {
            Self::extract_titles(&title_lines)
        };

        SessionPreview {
            project_name: acc.project_name,
            prompt_snippet: acc.snippet,
            title: tail_custom
                .or(tail_gen)
                .or(acc.custom_title)
                .or(acc.generated_title),
            summary: tail_summary.or(acc.summary),
            session_id: acc.session_id,
            workspace_path: acc.workspace_path,
            parent_session_id: acc.parent_session_id,
        }
    }

    pub fn read_compressed_jsonl_preview(
        &self,
        path: &Path,
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> SessionPreview {
        let expects_embedded_title = file_name_str(path).to_lowercase().ends_with(".zstd");
        let mut scanned_offset: usize = 0;
        let mut acc = HeadAccumulator::default();

        let scan_incremental = |buffer: &[u8],
                                include_trailing_incomplete: bool,
                                scanned_offset: &mut usize,
                                acc: &mut HeadAccumulator| {
            let mut line_start = *scanned_offset;
            let mut idx = *scanned_offset;
            while idx < buffer.len() && acc.scanned_lines < Self::MAX_LINES_TO_SCAN {
                if buffer[idx] == b'\n' {
                    let mut line_end = idx;
                    if line_end > line_start && buffer[line_end - 1] == b'\r' {
                        line_end -= 1;
                    }
                    if line_end > line_start {
                        acc.process_head_line(&buffer[line_start..line_end], prompt_extraction);
                    }
                    line_start = idx + 1;
                }
                idx += 1;
            }
            *scanned_offset = line_start;

            if include_trailing_incomplete
                && line_start < buffer.len()
                && acc.scanned_lines < Self::MAX_LINES_TO_SCAN
            {
                let mut line_end = buffer.len();
                if line_end > line_start && buffer[line_end - 1] == b'\r' {
                    line_end -= 1;
                }
                if line_end > line_start {
                    acc.process_head_line(&buffer[line_start..line_end], prompt_extraction);
                }
            }
        };

        let mut stop_fn = |partial: &[u8]| -> bool {
            scan_incremental(partial, false, &mut scanned_offset, &mut acc);
            if expects_embedded_title {
                return acc.project_name.is_some()
                    && (acc.custom_title.is_some() || acc.generated_title.is_some());
            }
            (acc.project_name.is_some()
                && (acc.custom_title.is_some()
                    || acc.generated_title.is_some()
                    || acc.snippet.is_some()))
                || acc.scanned_lines >= Self::MAX_LINES_TO_SCAN
        };

        let Some(decompressed) = ZstandardDecoder::decompress_file_prefix(
            path,
            Self::MAX_COMPRESSED_READ_BYTES,
            Self::MAX_DECOMPRESSED_BYTES,
            self.platform_ref(),
            Some(&mut stop_fn),
        ) else {
            return SessionPreview::default();
        };
        if decompressed.is_empty() {
            return SessionPreview::default();
        }

        scan_incremental(&decompressed, true, &mut scanned_offset, &mut acc);

        if Self::may_contain_title_marker(&decompressed) {
            let lines = Self::split_line_slices(&decompressed);
            let (tail_custom, tail_gen, tail_summary) = Self::extract_titles(&lines);
            return SessionPreview {
                project_name: acc.project_name,
                prompt_snippet: acc.snippet,
                title: tail_custom
                    .or(tail_gen)
                    .or(acc.custom_title)
                    .or(acc.generated_title),
                summary: tail_summary.or(acc.summary),
                session_id: acc.session_id,
                workspace_path: acc.workspace_path,
                parent_session_id: acc.parent_session_id,
            };
        }

        SessionPreview {
            project_name: acc.project_name,
            prompt_snippet: acc.snippet,
            title: acc.custom_title.or(acc.generated_title),
            summary: acc.summary,
            session_id: acc.session_id,
            workspace_path: acc.workspace_path,
            parent_session_id: acc.parent_session_id,
        }
    }

    pub fn parse_jsonl_preview(
        &self,
        data: &[u8],
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> SessionPreview {
        if data.is_empty() {
            return SessionPreview::default();
        }
        let lines = Self::split_line_slices(data);
        let mut acc = HeadAccumulator::default();
        for line in lines.iter().take(Self::MAX_LINES_TO_SCAN) {
            acc.process_head_line(line, prompt_extraction);
            if acc.project_name.is_some()
                && acc.snippet.is_some()
                && (acc.custom_title.is_some() || acc.generated_title.is_some())
            {
                break;
            }
        }
        let (tail_custom, tail_gen, tail_summary) = if Self::may_contain_title_marker(data) {
            Self::extract_titles(&lines)
        } else {
            (None, None, None)
        };
        SessionPreview {
            project_name: acc.project_name,
            prompt_snippet: acc.snippet,
            title: tail_custom
                .or(tail_gen)
                .or(acc.custom_title)
                .or(acc.generated_title),
            summary: tail_summary.or(acc.summary),
            session_id: acc.session_id,
            workspace_path: acc.workspace_path,
            parent_session_id: acc.parent_session_id,
        }
    }

    // MARK: - Directory-Shaped Session Resolvers

    fn resolve_directory_session_metadata(
        &self,
        dir_path: &Path,
        metadata_rule: Option<&SessionMetadataRule>,
        session_index: &ClientSessionIndex,
    ) -> Option<SessionItemMetadata> {
        let name = file_name_str(dir_path);
        let candidate_id = Self::extract_session_identifier(&name, true);
        let named_id = Self::exact_session_identifier(&name, true);

        let direct = if let Some(adapter) = metadata_rule.and_then(|r| r.directory_adapter.as_deref())
        {
            session_adapters::run_directory_adapter(self, adapter, dir_path, session_index)
        } else if metadata_rule.and_then(|r| r.directory)
            == Some(SessionDirectoryKind::NestedTranscripts)
        {
            self.read_nested_transcript_directory(dir_path)
        } else {
            None
        };

        if let Some(ref cid) = candidate_id {
            if let Some(indexed) = session_index.lookup(cid) {
                let label = if metadata_rule.and_then(|r| r.directory)
                    == Some(SessionDirectoryKind::Workspace)
                {
                    "会话工作区"
                } else {
                    "会话目录"
                };
                let description = indexed
                    .best_title()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("{label} ({})", Self::extract_short_identifier(cid)));
                return Some(
                    SessionItemMetadata {
                        display_name: join_non_empty(
                            &[indexed.project_name.as_deref(), Some(description.as_str())],
                            " · ",
                        ),
                        title: indexed.best_title().map(ToString::to_string),
                        project_name: indexed.project_name.clone(),
                        resolved_record: Some(indexed.clone()),
                        resolved_session_id: Some(cid.clone()),
                        ..Default::default()
                    }
                    .applying_ownership(
                        named_id.as_deref(),
                        direct.as_ref().and_then(|d| d.resolved_session_id.as_deref()),
                        direct
                            .as_ref()
                            .and_then(|d| d.resolved_record.as_ref())
                            .and_then(|r| r.workspace_path.as_deref()),
                        session_index,
                        false,
                    ),
                );
            }
        }

        if let Some(indexed) = session_index.lookup_workspace_path(dir_path) {
            if let Some(title) = indexed.best_title() {
                return Some(
                    SessionItemMetadata {
                        display_name: format!("{name} · {title}"),
                        title: indexed.title.clone().or_else(|| Some(title.to_string())),
                        project_name: indexed.project_name.clone().or_else(|| Some(name.clone())),
                        resolved_record: Some(indexed.clone()),
                        resolved_session_id: candidate_id,
                        ..Default::default()
                    }
                    .applying_ownership(
                        named_id.as_deref(),
                        direct.as_ref().and_then(|d| d.resolved_session_id.as_deref()),
                        direct
                            .as_ref()
                            .and_then(|d| d.resolved_record.as_ref())
                            .and_then(|r| r.workspace_path.as_deref()),
                        session_index,
                        false,
                    ),
                );
            }
        }

        if let Some(d) = direct {
            let rep_id = d.resolved_session_id.clone();
            let ws_path = d
                .resolved_record
                .as_ref()
                .and_then(|r| r.workspace_path.clone());
            return Some(d.applying_ownership(
                named_id.as_deref(),
                rep_id.as_deref(),
                ws_path.as_deref(),
                session_index,
                false,
            ));
        }

        if metadata_rule.and_then(|r| r.directory) == Some(SessionDirectoryKind::Workspace)
            && Self::is_uuid_named_entry(&name, true)
        {
            return Some(
                SessionItemMetadata {
                    display_name: format!("会话工作区 ({})", Self::extract_short_identifier(&name)),
                    safety_note_override: Some(
                        "未找到关联会话（可能已删除或归档）· 单次对话产生的本地产物与草稿目录。"
                            .to_string(),
                    ),
                    safety_note_override_message: Some(LocalizedMessage::new(
                        "core.session.orphanArtifact",
                    )),
                    ..Default::default()
                }
                .applying_ownership(named_id.as_deref(), None, None, session_index, false),
            );
        }

        if let Some(ref nid) = named_id {
            return Some(
                SessionItemMetadata::display_only(name)
                    .applying_ownership(Some(nid), None, None, session_index, false),
            );
        }
        None
    }

    fn read_nested_transcript_directory(&self, dir_path: &Path) -> Option<SessionItemMetadata> {
        let candidates = Self::find_bounded_metadata_files(
            dir_path,
            3,
            8,
            &["json", "jsonl"],
            self.platform_ref(),
        );
        let single_candidate = candidates.len() == 1;
        for file in candidates {
            let preview = if PlatformPath::path_extension(&file_name_str(&file))
                .eq_ignore_ascii_case("jsonl")
            {
                self.read_jsonl_preview(&file, None)
            } else {
                self.read_json_session_metadata(&file)
            };
            let best = preview
                .title
                .as_deref()
                .or(preview.summary.as_deref())
                .or(preview.prompt_snippet.as_deref())
                .or(preview.project_name.as_deref());
            if let Some(best_str) = best {
                let lead = preview
                    .title
                    .as_deref()
                    .or(preview.summary.as_deref())
                    .or(preview.prompt_snippet.as_deref());
                let label = match lead {
                    Some(l) => join_non_empty(&[preview.project_name.as_deref(), Some(l)], " · "),
                    None => best_str.to_string(),
                };
                return Some(SessionItemMetadata {
                    display_name: label,
                    title: preview.title.clone(),
                    project_name: preview.project_name.clone(),
                    resolved_record: Some(SessionRecord {
                        title: preview.title,
                        project_name: preview.project_name,
                        prompt_snippet: preview.prompt_snippet,
                        summary: None,
                        workspace_path: single_candidate.then_some(preview.workspace_path).flatten(),
                    }),
                    resolved_session_id: single_candidate.then_some(preview.session_id).flatten(),
                    ..Default::default()
                });
            }
        }
        None
    }

    pub fn read_json_session_metadata(&self, path: &Path) -> SessionPreview {
        let Some(data) =
            Self::read_bounded_regular_file(path, Self::MAX_SMALL_JSON_BYTES, self.platform_ref())
        else {
            return SessionPreview::default();
        };
        let Some(json) = Self::parse_json(&data) else {
            return SessionPreview::default();
        };

        let session_id = Self::non_blank(json.get("id"))
            .or_else(|| Self::non_blank(json.get("sessionId")))
            .or_else(|| Self::non_blank(json.get("session_id")))
            .or_else(|| Self::non_blank(json.get("cliSessionId")));

        let title = Self::non_blank(json.get("customTitle"))
            .or_else(|| Self::non_blank(json.get("title")))
            .or_else(|| Self::non_blank(json.get("topic")))
            .or_else(|| Self::non_blank(json.get("thread_name")))
            .or_else(|| {
                json.get("metadata")
                    .and_then(Value::as_object)
                    .and_then(|m| Self::non_blank(m.get("title")))
            });

        let summary = Self::non_blank(json.get("summary"));
        let mut snippet = json
            .get("initialMessage")
            .and_then(Value::as_str)
            .and_then(|s| Self::sanitize_prompt_snippet(s, None))
            .or_else(|| {
                json.get("firstPrompt")
                    .and_then(Value::as_str)
                    .and_then(|s| Self::sanitize_prompt_snippet(s, None))
            });

        if snippet.is_none() {
            if let Some(messages) = json.get("messages").and_then(Value::as_array) {
                for msg in messages.iter().take(10) {
                    let Some(m) = msg.as_object() else { continue };
                    let role = m
                        .get("role")
                        .and_then(Value::as_str)
                        .or_else(|| m.get("type").and_then(Value::as_str));
                    if role == Some("user") {
                        if let Some(content) = m.get("content") {
                            if let Some(text) = Self::extract_text(content, None) {
                                if let Some(cleaned) = Self::sanitize_prompt_snippet(&text, None) {
                                    snippet = Some(cleaned);
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }

        let cwd =
            Self::declared_workspace_path(Some(&json)).or_else(|| Self::non_blank(json.get("directory")));
        let project_name = cwd
            .as_deref()
            .or_else(|| Self::non_blank(json.get("path")).as_deref().map(|_| ""))
            .and_then(|_| {
                cwd.as_deref()
                    .map(Self::project_name_from_path)
                    .unwrap_or_else(|| {
                        Self::non_blank(json.get("path"))
                            .and_then(|p| Self::project_name_from_path(&p))
                    })
            });

        SessionPreview {
            project_name,
            prompt_snippet: snippet,
            title,
            summary,
            session_id,
            workspace_path: cwd,
            parent_session_id: None,
        }
    }

    // MARK: - Task Workspaces & Worktrees

    pub fn task_workspace_metadata(
        &self,
        item_path: &Path,
        parent_folder_name: Option<&str>,
        worktree_info: Option<&GitWorktreeInfo>,
        completed_task_title: Option<&str>,
        session_index: &ClientSessionIndex,
    ) -> SessionItemMetadata {
        let folder_name = file_name_str(item_path);
        let task_label = SessionProjectID::format_task_label(&folder_name);
        let cleaned_parent = parent_folder_name.and_then(SessionProjectID::clean_workspace_project_slug);
        let repo_name = worktree_info.and_then(GitWorktreeInfo::repository_name);

        let project_name = if let Some(ref repo) = repo_name {
            if !repo.is_empty() {
                if let Some(ref cp) = cleaned_parent {
                    if !Self::looks_like_short_random_id(cp) {
                        Some(cp.clone())
                    } else {
                        Some(repo.clone())
                    }
                } else {
                    Some(repo.clone())
                }
            } else {
                cleaned_parent.clone()
            }
        } else {
            cleaned_parent.clone()
        };

        let lookup_path = worktree_info
            .map(|w| w.worktree_path.as_path())
            .unwrap_or(item_path);
        let exact_key = PlatformPath::normalize_path(lookup_path).to_lowercase();
        let indexed_session_title = session_index
            .by_workspace_path
            .get(&exact_key)
            .and_then(SessionRecord::best_title)
            .map(ToString::to_string);

        let resolved_summary = completed_task_title
            .map(ToString::to_string)
            .or(indexed_session_title);

        let base_label = if let Some(ref proj) = project_name {
            if proj.to_lowercase() == task_label.to_lowercase() {
                if let Some(pfn) = parent_folder_name.filter(|s| !s.is_empty()) {
                    format!("{proj} · {pfn}")
                } else {
                    task_label.clone()
                }
            } else {
                format!("{proj} · {task_label}")
            }
        } else {
            task_label.clone()
        };

        let display_name = if let Some(ref summary) = resolved_summary {
            if !summary.is_empty() {
                if summary.to_lowercase().contains(&task_label.to_lowercase()) {
                    match project_name {
                        Some(ref p) => format!("{p} · {summary}"),
                        None => summary.clone(),
                    }
                } else {
                    format!("{base_label} · {summary}")
                }
            } else {
                base_label.clone()
            }
        } else {
            base_label.clone()
        };

        let evidence = if let Some(wt) = worktree_info {
            let common_norm = PlatformPath::normalize_path(&wt.common_git_dir_path);
            if PlatformPath::last_path_component(&common_norm).eq_ignore_ascii_case(".git") {
                PlatformPath::parent(&common_norm)
                    .and_then(|p| SessionProjectEvidence::workspace_path(Some(&p), None))
                    .map(SessionProjectEvidence::Reported)
            } else {
                let wt_norm = PlatformPath::normalize_path(&wt.worktree_path);
                SessionProjectEvidence::workspace_path(Some(&wt_norm), None)
                    .map(SessionProjectEvidence::Reported)
            }
        } else {
            let ws_norm = PlatformPath::normalize_path(item_path);
            SessionProjectEvidence::workspace_path(Some(&ws_norm), None)
                .map(SessionProjectEvidence::Reported)
        };

        let resolved_project_name = if worktree_info.is_none()
            && cleaned_parent
                .as_deref()
                .is_some_and(SessionProjectID::is_date_bucket_directory_name)
        {
            Some(base_label)
        } else {
            project_name
        };

        SessionItemMetadata {
            display_name: display_name.clone(),
            title: Some(display_name),
            project_name: resolved_project_name,
            project_evidence: evidence,
            ..Default::default()
        }
    }

    pub fn task_workspace_completion_title(
        &self,
        path: &Path,
        title_keys: &[String],
    ) -> Option<String> {
        if title_keys.is_empty() {
            return None;
        }
        let data = Self::read_bounded_regular_file(path, 16_384, self.platform_ref())?;
        let json = Self::parse_json(&data)?;
        for key in title_keys {
            if let Some(value) = Self::non_blank(json.get(key)) {
                return Self::collapse_and_truncate_text(
                    &value,
                    Self::MAX_SANITIZED_TITLE_CHARACTERS,
                );
            }
        }
        None
    }

    // MARK: - Public & Crate-Internal Static Helpers

    pub(crate) fn list_directory_entries(
        dir: &Path,
        skip_hidden: bool,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Option<Vec<PathBuf>> {
        let host = HostPlatformAdapter::new();
        let adapter: &dyn PlatformAdapter = platform.unwrap_or(&host);
        let entries = adapter.contents_of_directory(dir).ok()?;
        if !skip_hidden {
            return Some(entries);
        }
        Some(
            entries
                .into_iter()
                .filter(|p| !file_name_str(p).starts_with('.'))
                .collect(),
        )
    }

    pub(crate) fn is_regular_non_symlink(
        path: &Path,
        platform: Option<&dyn PlatformAdapter>,
    ) -> bool {
        let host = HostPlatformAdapter::new();
        let adapter: &dyn PlatformAdapter = platform.unwrap_or(&host);
        adapter
            .identity(path)
            .is_ok_and(|id| id.kind == FileKind::Regular)
    }

    pub(crate) fn is_directory_non_symlink(
        path: &Path,
        platform: Option<&dyn PlatformAdapter>,
    ) -> bool {
        let host = HostPlatformAdapter::new();
        let adapter: &dyn PlatformAdapter = platform.unwrap_or(&host);
        adapter
            .identity(path)
            .is_ok_and(|id| id.kind == FileKind::Directory)
    }

    fn find_embedded_session_file(
        dir_path: &Path,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Option<PathBuf> {
        let mut entries = Self::list_directory_entries(dir_path, true, platform)?;
        entries.sort_by(|a, b| file_name_str(b).cmp(&file_name_str(a)));
        for url in entries {
            if !Self::is_regular_non_symlink(&url, platform) {
                continue;
            }
            let lower = file_name_str(&url).to_lowercase();
            if lower.starts_with("session") && Self::is_jsonl_or_compressed_jsonl(&lower) {
                return Some(url);
            }
        }
        None
    }

    pub(crate) fn find_bounded_metadata_files(
        root_path: &Path,
        max_depth: usize,
        max_files: usize,
        extensions: &[&str],
        platform: Option<&dyn PlatformAdapter>,
    ) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
        queue.push_back((root_path.to_path_buf(), 0));
        let mut visited_dirs = 0usize;
        const MAX_DIRS_TO_VISIT: usize = 32;

        while let Some((dir, depth)) = queue.pop_front() {
            if found.len() >= max_files || visited_dirs >= MAX_DIRS_TO_VISIT {
                break;
            }
            visited_dirs += 1;
            let Some(children) = Self::list_directory_entries(&dir, true, platform) else {
                continue;
            };
            for child in children {
                if Self::is_regular_non_symlink(&child, platform) {
                    let ext = PlatformPath::path_extension(&file_name_str(&child)).to_lowercase();
                    if extensions.iter().any(|e| *e == ext) {
                        found.push(child);
                        if found.len() >= max_files {
                            break;
                        }
                    }
                } else if Self::is_directory_non_symlink(&child, platform) && depth < max_depth {
                    queue.push_back((child, depth + 1));
                }
            }
        }
        found
    }

    fn describe_image_directory_count(
        dir_path: &Path,
        fallback_file_count: usize,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Option<String> {
        const IMAGE_EXTS: &[&str] = &[
            "png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "bmp", "tiff", "svg",
        ];
        let Some(children) = Self::list_directory_entries(dir_path, true, platform) else {
            return (fallback_file_count > 0).then(|| format!("{fallback_file_count} 个文件"));
        };
        let mut image_count = 0usize;
        let mut total_regular = 0usize;
        for child in children {
            if !Self::is_regular_non_symlink(&child, platform) {
                continue;
            }
            total_regular += 1;
            let ext = PlatformPath::path_extension(&file_name_str(&child)).to_lowercase();
            if IMAGE_EXTS.contains(&ext.as_str()) {
                image_count += 1;
            }
        }
        if image_count > 0 {
            return Some(format!("{image_count} 张图片"));
        }
        let count = total_regular.max(fallback_file_count);
        (count > 0).then(|| format!("{count} 个文件"))
    }

    pub fn is_jsonl_or_compressed_jsonl(lower_file_name: &str) -> bool {
        lower_file_name.ends_with(".jsonl")
            || lower_file_name.ends_with(".jsonl.zst")
            || lower_file_name.ends_with(".jsonl.zstd")
    }

    pub fn is_uuid_named_entry(name: &str, is_directory: bool) -> bool {
        let stem = Self::strip_known_session_extensions(name, is_directory);
        is_uuid_string(&stem)
    }

    fn exact_session_identifier(name: &str, is_directory: bool) -> Option<String> {
        let stem = Self::strip_known_session_extensions(name, is_directory);
        if is_uuid_string(&stem) {
            return Some(stem);
        }
        if stem.starts_with("rollout-") {
            return Self::parse_codex_rollout_name(name).2;
        }
        if let Some(tail) = stem.strip_prefix("session-") {
            if is_uuid_string(tail) {
                return Some(tail.to_string());
            }
        }
        if stem.starts_with("ses_") || stem.starts_with("sess_") {
            return Some(stem);
        }
        None
    }

    pub fn extract_session_identifier(name: &str, is_directory: bool) -> Option<String> {
        let stem = Self::strip_known_session_extensions(name, is_directory);
        if is_uuid_string(&stem) {
            return Some(stem.to_lowercase());
        }
        if stem.starts_with("rollout-") {
            if let Some(uuid) = Self::parse_codex_rollout_name(name).2 {
                return Some(uuid.to_lowercase());
            }
        }
        if let Some(tail) = stem.strip_prefix("session-") {
            if is_uuid_string(tail) {
                return Some(tail.to_lowercase());
            }
        }
        if let Some(tail) = stem.strip_prefix("draft-") {
            if is_uuid_string(tail) {
                return Some(tail.to_lowercase());
            }
        }
        if let Some(uuid) = Self::extract_embedded_uuid(&stem) {
            return Some(uuid);
        }
        if stem.starts_with("ses_") || stem.starts_with("sess_") {
            return Some(stem.to_lowercase());
        }
        None
    }

    fn strip_known_session_extensions(name: &str, is_directory: bool) -> String {
        if is_directory {
            return name.to_string();
        }
        const SUFFIXES: &[&str] = &[
            ".file-rollback.ndjson",
            ".jsonl.zstd",
            ".jsonl.zst",
            ".jsonl",
            ".ndjson",
            ".json",
            ".txt",
            ".log",
            ".pb",
        ];
        for suffix in SUFFIXES {
            if let Some(stem) = strip_suffix_ignore_ascii_case(name, suffix) {
                return stem.to_string();
            }
        }
        PlatformPath::deleting_path_extension(name)
    }

    pub fn extract_embedded_uuid(text: &str) -> Option<String> {
        let chars: Vec<char> = text.chars().collect();
        if chars.len() < 36 {
            return None;
        }
        for idx in 0..=(chars.len() - 36) {
            if chars[idx + 8] == '-'
                && chars[idx + 13] == '-'
                && chars[idx + 18] == '-'
                && chars[idx + 23] == '-'
            {
                let candidate: String = chars[idx..idx + 36].iter().collect();
                if is_uuid_string(&candidate) {
                    return Some(candidate.to_lowercase());
                }
            }
        }
        None
    }

    pub(crate) fn open_regular_file(
        path: &Path,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Option<Box<dyn ReadOnlyFileReader>> {
        let host = HostPlatformAdapter::new();
        let adapter: &dyn PlatformAdapter = platform.unwrap_or(&host);
        adapter.open_read_only_regular_file(path)
    }

    pub(crate) fn read_bounded_regular_file(
        path: &Path,
        max_bytes: usize,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Option<Vec<u8>> {
        let mut handle = Self::open_regular_file(path, platform)?;
        let data = handle.read_up_to(max_bytes)?;
        if data.is_empty() {
            None
        } else {
            Some(data)
        }
    }

    pub(crate) fn parse_json(data: &[u8]) -> Option<Map<String, Value>> {
        match serde_json::from_slice::<Value>(data).ok()? {
            Value::Object(map) => Some(map),
            _ => None,
        }
    }

    pub(crate) fn non_blank(value: Option<&Value>) -> Option<String> {
        let text = value?.as_str()?.trim();
        if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        }
    }

    pub(crate) fn non_blank_str(value: Option<&str>) -> Option<String> {
        let text = value?.trim();
        if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        }
    }

    fn declared_workspace_path(json: Option<&Map<String, Value>>) -> Option<String> {
        let obj = json?;
        Self::non_blank(obj.get("workspaceRoot"))
            .or_else(|| Self::non_blank(obj.get("projectPath")))
            .or_else(|| Self::non_blank(obj.get("cwd")))
    }

    fn extract_cwd(json: &Map<String, Value>) -> Option<String> {
        let data = json.get("data").and_then(Value::as_object);
        Self::declared_workspace_path(Some(json))
            .or_else(|| Self::declared_workspace_path(json.get("payload").and_then(Value::as_object)))
            .or_else(|| Self::declared_workspace_path(data))
            .or_else(|| {
                Self::declared_workspace_path(
                    data.and_then(|d| d.get("context")).and_then(Value::as_object),
                )
            })
    }

    pub fn project_name_from_path(path: &str) -> Option<String> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return None;
        }
        let normalized = PlatformPath::normalize(trimmed);
        let last = PlatformPath::last_path_component(&normalized);
        if last.is_empty() || PlatformPath::is_root(&normalized) {
            return None;
        }
        if last == "workdir" || last == "worktree" {
            if let Some(parent_path) = PlatformPath::parent(&normalized) {
                if !PlatformPath::is_root(&parent_path) {
                    let raw_task = PlatformPath::last_path_component(&parent_path);
                    if !raw_task.is_empty() {
                        let task_label = SessionProjectID::format_task_label(&raw_task);
                        if let Some(project_path) = PlatformPath::parent(&parent_path) {
                            if !PlatformPath::is_root(&project_path) {
                                let raw_proj = PlatformPath::last_path_component(&project_path);
                                if let Some(cleaned) =
                                    SessionProjectID::clean_workspace_project_slug(&raw_proj)
                                {
                                    if cleaned.to_lowercase() != task_label.to_lowercase() {
                                        return Some(format!("{cleaned} · {task_label}"));
                                    }
                                }
                            }
                        }
                        return Some(task_label);
                    }
                }
            }
        }
        if let Some(parent_path) = PlatformPath::parent(&normalized) {
            if !PlatformPath::is_root(&parent_path) {
                let parent_name = PlatformPath::last_path_component(&parent_path);
                if SessionProjectID::is_date_bucket_directory_name(&parent_name) {
                    return Some(format!("{parent_name} · {last}"));
                }
            }
        }
        Some(last)
    }

    pub(crate) fn readable_project_token(raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || is_uuid_string(trimmed) {
            return None;
        }
        if trimmed.contains('/') || trimmed.contains('\\') {
            return Self::project_name_from_path(trimmed);
        }
        Some(trimmed.to_string())
    }

    pub(crate) fn parse_workspace_uris(raw: Option<&str>) -> (Option<String>, Option<String>, bool) {
        let Some(raw) = Self::non_blank_str(raw) else {
            return (None, None, false);
        };
        let uri_strings: Vec<String> = if raw.starts_with('[') {
            serde_json::from_str::<Vec<String>>(&raw).unwrap_or_else(|_| vec![raw])
        } else {
            vec![raw]
        };

        let paths: Vec<String> = uri_strings
            .iter()
            .filter_map(|uri| {
                if let Some(file_path) = parse_local_file_uri(uri) {
                    return Some(PlatformPath::normalize(&file_path));
                }
                if PlatformPath::is_absolute(uri) {
                    return Some(PlatformPath::normalize(uri));
                }
                None
            })
            .collect();

        let project_paths: Vec<&String> = paths
            .iter()
            .filter(|p| {
                let lower = p.to_ascii_lowercase().replace('\\', "/");
                !lower.starts_with("/private/var/folders/")
                    && !lower.starts_with("/var/folders/")
                    && !lower.starts_with("/tmp/")
                    && !lower.starts_with("/private/tmp/")
                    && !lower.contains("/appdata/local/temp/")
                    && !lower.ends_with("/appdata/local/temp")
            })
            .collect();

        let Some(preferred) = project_paths.first().copied().or_else(|| paths.first()) else {
            return (None, None, false);
        };
        let plausible: Vec<&String> = if project_paths.is_empty() {
            paths.iter().collect()
        } else {
            project_paths
        };
        let distinct: HashSet<String> = plausible
            .into_iter()
            .filter_map(|p| SessionProjectEvidence::workspace_path(Some(p), None))
            .collect();
        (
            Self::project_name_from_path(preferred),
            Some(preferred.clone()),
            distinct.len() > 1,
        )
    }

    fn is_encoded_project_folder_name(name: &str) -> bool {
        if name.starts_with("Users-") || name.starts_with("-Users-") {
            return true;
        }
        let bytes = name.as_bytes();
        // Windows Claude Code encodes `C:\Users\Alice\...` as `C--Users-Alice-...`
        // and `E:\workspace\foo` as `E--workspace-foo`.
        bytes.len() >= 4
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b'-'
            && bytes[2] == b'-'
    }

    pub fn decode_encoded_project_name(encoded: &str) -> Option<String> {
        let trimmed = encoded.trim_matches('-');
        if trimmed.is_empty() {
            return None;
        }
        let mut tail: Vec<&str> = trimmed.split('-').filter(|s| !s.is_empty()).collect();
        if tail.is_empty() {
            return None;
        }
        if tail.len() >= 3
            && tail[0].len() == 1
            && tail[0].as_bytes()[0].is_ascii_alphabetic()
            && tail[1].eq_ignore_ascii_case("Users")
        {
            tail.drain(0..3);
        } else if tail.len() >= 2 && tail[0].eq_ignore_ascii_case("Users") {
            tail.drain(0..2);
        } else if tail.len() >= 2
            && tail[0].len() == 1
            && tail[0].as_bytes()[0].is_ascii_alphabetic()
            && encoded.as_bytes().get(1..3) == Some(b"--")
        {
            tail.remove(0);
        }
        const LEADING_NOISE: &[&str] = &[
            "workspace",
            "workspaces",
            "projects",
            "Documents",
            "Desktop",
            "github",
            "side",
            "job",
            "temp",
        ];
        while tail.len() > 2 && LEADING_NOISE.contains(&tail[0]) {
            tail.remove(0);
        }

        let host_platform = HostPlatformAdapter::new().platform();
        for markers in BuiltInCatalog::encoded_project_name_markers(host_platform) {
            let mut slice: &[&str] = &tail;
            for marker in &markers {
                match slice.iter().position(|s| *s == marker.as_str()) {
                    Some(idx) => slice = &slice[idx + 1..],
                    None => {
                        slice = &[];
                        break;
                    }
                }
            }
            if !slice.is_empty() {
                tail = slice.to_vec();
                break;
            }
        }

        let joined = if tail.is_empty() {
            trimmed.to_string()
        } else {
            tail.join("-")
        };
        if joined.chars().count() <= 34 {
            Some(joined)
        } else {
            let prefix: String = joined.chars().take(32).collect();
            Some(format!("{prefix}…"))
        }
    }

    pub(crate) fn extract_short_identifier(stem: &str) -> String {
        if stem.chars().count() <= 8 {
            return stem.to_string();
        }
        if let Some(underscore_idx) = stem.rfind('_') {
            let after = &stem[underscore_idx + 1..];
            if after.chars().count() >= 8 {
                return after.chars().take(8).collect();
            }
        }
        if let Some(after) = stem.strip_prefix("session-") {
            if after.chars().count() >= 8 {
                return after.chars().take(8).collect();
            }
        }
        stem.chars().take(8).collect()
    }

    fn parse_codex_rollout_name(file_name: &str) -> (Option<String>, String, Option<String>) {
        let stem = strip_suffix_ignore_ascii_case(file_name, ".jsonl.zstd")
            .or_else(|| strip_suffix_ignore_ascii_case(file_name, ".jsonl.zst"))
            .or_else(|| strip_suffix_ignore_ascii_case(file_name, ".jsonl"))
            .unwrap_or(file_name);

        let Some(remainder) = stem.strip_prefix("rollout-") else {
            return (None, Self::extract_short_identifier(stem), None);
        };

        let chars: Vec<char> = remainder.chars().collect();
        if chars.len() >= 19
            && chars[4] == '-'
            && chars[7] == '-'
            && chars[10] == 'T'
            && chars[13] == '-'
            && chars[16] == '-'
        {
            let date_part: String = chars[0..10].iter().collect();
            let hour: String = chars[11..13].iter().collect();
            let minute: String = chars[14..16].iter().collect();
            let date_text = format!("{date_part} {hour}:{minute}");

            let id_start = 20.min(chars.len());
            let id_tail: String = chars[id_start..].iter().collect();
            let short_id = if id_tail.is_empty() {
                Self::extract_short_identifier(stem)
            } else {
                id_tail.chars().take(8).collect()
            };
            let uuid = is_uuid_string(&id_tail).then_some(id_tail);
            return (Some(date_text), short_id, uuid);
        }

        (None, Self::extract_short_identifier(remainder), None)
    }

    pub(crate) fn format_subagent_title(parent_title: &str) -> String {
        if parent_title.ends_with("（子代理）") {
            parent_title.to_string()
        } else {
            format!("{parent_title}（子代理）")
        }
    }

    pub(crate) fn extract_parent_thread_id(object: Option<&Value>) -> Option<String> {
        let dict = object?.as_object()?;
        if let Some(direct) = Self::non_blank(dict.get("parent_thread_id")) {
            return Some(direct);
        }
        if let Some(subagent) = dict.get("subagent").and_then(Value::as_object) {
            if let Some(direct) = Self::non_blank(subagent.get("parent_thread_id")) {
                return Some(direct);
            }
            if let Some(spawn) = subagent.get("thread_spawn").and_then(Value::as_object) {
                if let Some(parent) = Self::non_blank(spawn.get("parent_thread_id")) {
                    return Some(parent);
                }
            }
        }
        None
    }

    pub(crate) fn sanitize_database_title(raw: &str) -> Option<String> {
        Self::collapse_and_truncate_text(raw, Self::MAX_SANITIZED_TITLE_CHARACTERS)
    }

    pub(crate) fn sanitize_prompt_snippet(
        raw: &str,
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> Option<String> {
        if let Some(rule) = prompt_extraction {
            if !rule.boilerplate_prefixes.is_empty() {
                let trimmed_start = raw.trim_start();
                if rule
                    .boilerplate_prefixes
                    .iter()
                    .any(|p| trimmed_start.starts_with(p))
                {
                    let extracted = Self::extract_marked_prompt(trimmed_start, rule)?;
                    return Self::collapse_and_truncate_text(
                        &extracted,
                        Self::MAX_SNIPPET_CHARACTERS,
                    );
                }
            }
        }
        Self::collapse_and_truncate_text(raw, Self::MAX_SNIPPET_CHARACTERS)
    }

    fn extract_marked_prompt(text: &str, rule: &PromptExtractionRule) -> Option<String> {
        if rule.inline_markers.is_empty() && rule.block_markers.is_empty() {
            return None;
        }
        let lines: Vec<&str> = text.lines().map(str::trim).collect();

        for line in &lines {
            for marker in &rule.inline_markers {
                if let Some(rest) = line.strip_prefix(marker.as_str()) {
                    let val = rest.trim();
                    if !val.is_empty() {
                        return Some(val.to_string());
                    }
                }
            }
        }

        for (index, line) in lines.iter().enumerate() {
            for marker in &rule.block_markers {
                if let Some(rest) = line.strip_prefix(marker.as_str()) {
                    let same_line = rest.trim();
                    if !same_line.is_empty() {
                        return Some(same_line.to_string());
                    }
                    let mut collected: Vec<&str> = Vec::new();
                    for next in &lines[index + 1..] {
                        if next.is_empty() {
                            if !collected.is_empty() {
                                break;
                            }
                            continue;
                        }
                        if next.starts_with("## ") || next.starts_with("---") {
                            break;
                        }
                        collected.push(next);
                        if collected.join(" ").chars().count() >= Self::MAX_SNIPPET_CHARACTERS * 2 {
                            break;
                        }
                    }
                    let joined = collected.join(" ");
                    let trimmed = joined.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
        None
    }

    pub fn collapse_and_truncate_text(raw: &str, max_characters: usize) -> Option<String> {
        const IGNORED_PREFIXES: &[&str] = &[
            "<environment_context>",
            "<INSTRUCTIONS>",
            "<system-reminder",
            "<recommended_plugins>",
            "<app-context>",
            "<skills_instructions>",
            "<plugins_instructions>",
            "<apps_instructions>",
            "<permissions",
            "<multi_agent_mode>",
            "<collaboration_mode>",
            "<turn_aborted>",
            "<user_shell_command>",
            "<local-command-",
            "<command-name>",
            "<command-message>",
            "<command-args>",
            "<task-notification>",
            "<USER_REQUEST>",
            "<external_system_instructions>",
            "# AGENTS.md",
            "<!-- BEGIN ",
        ];
        let trimmed_start = raw.trim_start();
        if trimmed_start.is_empty() {
            return None;
        }
        if IGNORED_PREFIXES
            .iter()
            .any(|prefix| trimmed_start.starts_with(prefix))
        {
            return None;
        }

        let mut result = String::with_capacity(max_characters + 4);
        let mut count = 0usize;
        let mut pending_space = false;
        let mut truncated = false;

        for ch in trimmed_start.chars() {
            if ch.is_whitespace() {
                if count > 0 {
                    pending_space = true;
                }
                continue;
            }
            if pending_space {
                if count >= max_characters {
                    truncated = true;
                    break;
                }
                result.push(' ');
                count += 1;
                pending_space = false;
            }
            if count >= max_characters {
                truncated = true;
                break;
            }
            result.push(ch);
            count += 1;
        }

        if count == 0 {
            return None;
        }
        if truncated {
            result.push('…');
        }
        Some(result)
    }

    fn may_contain_title_marker(data: &[u8]) -> bool {
        const NEEDLES: &[&[u8]] = &[
            b"\"customTitle\"",
            b"\"aiTitle\"",
            b"\"session_info\"",
            b"\"summary\"",
            b"\"session/title\"",
            b"\"session.title_changed\"",
        ];
        NEEDLES.iter().any(|needle| contains_subslice(data, needle))
    }

    fn split_line_slices(data: &[u8]) -> Vec<Vec<u8>> {
        let mut result = Vec::with_capacity(32);
        let mut start = 0usize;
        for (idx, &b) in data.iter().enumerate() {
            if b == b'\n' {
                let mut end = idx;
                if end > start && data[end - 1] == b'\r' {
                    end -= 1;
                }
                if end > start {
                    result.push(data[start..end].to_vec());
                }
                start = idx + 1;
            }
        }
        if start < data.len() {
            let mut end = data.len();
            if end > start && data[end - 1] == b'\r' {
                end -= 1;
            }
            if end > start {
                result.push(data[start..end].to_vec());
            }
        }
        result
    }

    fn extract_titles(lines: &[Vec<u8>]) -> (Option<String>, Option<String>, Option<String>) {
        let mut custom_title = None;
        let mut generated_title = None;
        let mut summary = None;
        for line in lines.iter().rev() {
            if !Self::may_contain_title_marker(line) {
                continue;
            }
            let Some(json) = Self::parse_json(line) else {
                continue;
            };
            Self::accumulate_title(&json, &mut custom_title, &mut generated_title, &mut summary);
        }
        (custom_title, generated_title, summary)
    }

    fn accumulate_title(
        json: &Map<String, Value>,
        custom_title: &mut Option<String>,
        generated_title: &mut Option<String>,
        summary: &mut Option<String>,
    ) {
        match json.get("type").and_then(Value::as_str) {
            Some("custom-title") => {
                if custom_title.is_none() {
                    *custom_title = Self::non_blank(json.get("customTitle"));
                }
            }
            Some("session_info") => {
                if custom_title.is_none() {
                    *custom_title = Self::non_blank(json.get("name"));
                }
            }
            Some("ai-title") => {
                if generated_title.is_none() {
                    *generated_title = Self::non_blank(json.get("aiTitle"));
                }
            }
            Some("summary") => {
                if summary.is_none() {
                    *summary = Self::non_blank(json.get("summary"));
                }
            }
            Some("session/title") | Some("session.title_changed") => {
                if generated_title.is_none() {
                    if let Some(data) = json.get("data").and_then(Value::as_object) {
                        *generated_title = Self::non_blank(data.get("title"));
                    }
                }
            }
            _ => {}
        }
    }

    fn extract_user_message(
        json: &Map<String, Value>,
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> Option<String> {
        let msg_type = json.get("type").and_then(Value::as_str);

        if msg_type == Some("user") {
            if json.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                return None;
            }
            if let Some(content) = json
                .get("message")
                .and_then(Value::as_object)
                .and_then(|m| m.get("content"))
            {
                return Self::extract_text(content, prompt_extraction);
            }
            if let Some(content) = json.get("content") {
                return Self::extract_text(content, prompt_extraction);
            }
        }

        if msg_type == Some("message") {
            if let Some(message) = json.get("message").and_then(Value::as_object) {
                if message.get("role").and_then(Value::as_str) == Some("user") {
                    if let Some(content) = message.get("content") {
                        return Self::extract_text(content, prompt_extraction);
                    }
                }
            }
            if json.get("role").and_then(Value::as_str) == Some("user") {
                if let Some(content) = json.get("content") {
                    return Self::extract_text(content, prompt_extraction);
                }
            }
        }

        if msg_type == Some("response_item") {
            if let Some(payload) = json.get("payload").and_then(Value::as_object) {
                if payload.get("type").and_then(Value::as_str) == Some("message")
                    && payload.get("role").and_then(Value::as_str) == Some("user")
                {
                    if let Some(content) = payload.get("content") {
                        return Self::extract_text(content, prompt_extraction);
                    }
                }
            }
        }

        if msg_type == Some("event_msg") {
            if let Some(payload) = json.get("payload").and_then(Value::as_object) {
                if payload.get("type").and_then(Value::as_str) == Some("user_message") {
                    if let Some(message) = payload.get("message") {
                        return Self::extract_text(message, prompt_extraction);
                    }
                }
            }
        }

        if msg_type == Some("user/message") {
            if let Some(content) = json
                .get("data")
                .and_then(Value::as_object)
                .and_then(|d| d.get("content"))
            {
                return Self::extract_text(content, prompt_extraction);
            }
        }

        if msg_type == Some("user.message") {
            if let Some(data) = json.get("data").and_then(Value::as_object) {
                if let Some(content) = data.get("content") {
                    if let Some(t) = Self::extract_text(content, prompt_extraction) {
                        return Some(t);
                    }
                }
                if let Some(transformed) = data.get("transformedContent") {
                    if let Some(t) = Self::extract_text(transformed, prompt_extraction) {
                        return Some(t);
                    }
                }
            }
        }

        if msg_type.is_none() && json.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(content) = json.get("content") {
                return Self::extract_text(content, prompt_extraction);
            }
        }

        None
    }

    fn extract_text(
        content: &Value,
        prompt_extraction: Option<&PromptExtractionRule>,
    ) -> Option<String> {
        if let Some(s) = content.as_str() {
            return Some(s.to_string());
        }
        if let Some(blocks) = content.as_array() {
            for block in blocks {
                let Some(obj) = block.as_object() else { continue };
                let block_type = obj
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_lowercase)
                    .unwrap_or_else(|| "text".to_string());
                if block_type != "text" && block_type != "input_text" {
                    continue;
                }
                if let Some(text) = obj.get("text").and_then(Value::as_str) {
                    if let Some(candidate) = Self::sanitize_prompt_snippet(text, prompt_extraction)
                    {
                        return Some(candidate);
                    }
                }
                if let Some(val) = obj
                    .get("text")
                    .and_then(Value::as_object)
                    .and_then(|d| d.get("value"))
                    .and_then(Value::as_str)
                {
                    if let Some(candidate) = Self::sanitize_prompt_snippet(val, prompt_extraction) {
                        return Some(candidate);
                    }
                }
            }
        }
        None
    }

    fn extract_tool_result_title(
        json: &Map<String, Value>,
        rule: &PromptExtractionRule,
    ) -> Option<String> {
        if rule.tool_result_title_fields.is_empty() {
            return None;
        }
        let msg_type = json.get("type").and_then(Value::as_str);
        let candidate_text = if msg_type == Some("message") {
            let message = json.get("message").and_then(Value::as_object)?;
            let role = message
                .get("role")
                .and_then(Value::as_str)
                .map(str::to_lowercase)
                .unwrap_or_default();
            if matches!(role.as_str(), "toolresult" | "tool" | "tool_result") {
                Self::raw_text(message.get("content"))
            } else {
                None
            }
        } else if msg_type == Some("tool_result") {
            Self::raw_text(json.get("content"))
        } else {
            None
        }?;

        if !rule
            .tool_result_title_fields
            .iter()
            .any(|f| candidate_text.contains(&format!("\"{f}\"")))
        {
            return None;
        }
        if !rule.tool_result_context_keys.is_empty()
            && !rule
                .tool_result_context_keys
                .iter()
                .any(|k| candidate_text.contains(&format!("\"{k}\"")))
        {
            return None;
        }

        let start_idx = candidate_text.find('{')?;
        let end_idx = candidate_text.rfind('}')?;
        if start_idx >= end_idx {
            return None;
        }
        let slice = &candidate_text[start_idx..=end_idx];
        let obj = Self::parse_json(slice.as_bytes())?;
        for field in &rule.tool_result_title_fields {
            let Some(raw_title) = Self::non_blank(obj.get(field)) else {
                continue;
            };
            if rule
                .boilerplate_prefixes
                .iter()
                .any(|p| raw_title.starts_with(p))
            {
                continue;
            }
            if let Some(sanitized) = Self::sanitize_database_title(&raw_title) {
                return Some(sanitized);
            }
        }
        None
    }

    fn raw_text(content: Option<&Value>) -> Option<String> {
        let content = content?;
        if let Some(s) = content.as_str() {
            return Some(s.to_string());
        }
        if let Some(blocks) = content.as_array() {
            let mut parts: Vec<&str> = Vec::new();
            for block in blocks {
                let Some(obj) = block.as_object() else { continue };
                if let Some(t) = obj.get("text").and_then(Value::as_str) {
                    parts.push(t);
                } else if let Some(v) = obj
                    .get("text")
                    .and_then(Value::as_object)
                    .and_then(|d| d.get("value"))
                    .and_then(Value::as_str)
                {
                    parts.push(v);
                }
            }
            return (!parts.is_empty()).then(|| parts.join("\n"));
        }
        None
    }

    fn looks_like_short_random_id(name: &str) -> bool {
        let len = name.chars().count();
        (3..=8).contains(&len) && name.bytes().all(|b| b.is_ascii_hexdigit())
    }
}

#[derive(Default)]
struct HeadAccumulator {
    project_name: Option<String>,
    workspace_path: Option<String>,
    snippet: Option<String>,
    session_id: Option<String>,
    parent_session_id: Option<String>,
    custom_title: Option<String>,
    generated_title: Option<String>,
    summary: Option<String>,
    scanned_lines: usize,
}

impl HeadAccumulator {
    fn process_head_line(
        &mut self,
        line_data: &[u8],
        prompt_extraction: Option<&PromptExtractionRule>,
    ) {
        if line_data.is_empty() || self.scanned_lines >= SessionMetadataReader::MAX_LINES_TO_SCAN {
            return;
        }
        self.scanned_lines += 1;
        if line_data.len() > SessionMetadataReader::MAX_HEAD_BYTES {
            return;
        }
        let Some(json) = SessionMetadataReader::parse_json(line_data) else {
            return;
        };

        let payload = json.get("payload").and_then(Value::as_object);
        if self.session_id.is_none() {
            let msg_type = json.get("type").and_then(Value::as_str);
            let raw_id = SessionMetadataReader::non_blank(json.get("sessionId"))
                .or_else(|| SessionMetadataReader::non_blank(json.get("session_id")))
                .or_else(|| {
                    payload.and_then(|p| SessionMetadataReader::non_blank(p.get("session_id")))
                })
                .or_else(|| {
                    if msg_type == Some("session_meta") {
                        payload.and_then(|p| SessionMetadataReader::non_blank(p.get("id")))
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    if msg_type == Some("session") {
                        SessionMetadataReader::non_blank(json.get("id"))
                    } else {
                        None
                    }
                });
            if raw_id.is_some() {
                self.session_id = raw_id;
            }
        }

        if self.parent_session_id.is_none() {
            let raw_parent = SessionMetadataReader::non_blank(json.get("parent_thread_id"))
                .or_else(|| SessionMetadataReader::non_blank(json.get("parentSessionId")))
                .or_else(|| {
                    payload
                        .and_then(|p| SessionMetadataReader::non_blank(p.get("parent_thread_id")))
                })
                .or_else(|| {
                    SessionMetadataReader::extract_parent_thread_id(
                        payload.and_then(|p| p.get("source")),
                    )
                });
            if raw_parent.is_some() {
                self.parent_session_id = raw_parent;
            }
        }

        if self.project_name.is_none() {
            if let Some(cwd) = SessionMetadataReader::extract_cwd(&json) {
                self.project_name = SessionMetadataReader::project_name_from_path(&cwd);
                self.workspace_path = Some(cwd);
            }
        }

        if self.snippet.is_none() {
            if let Some(user_text) =
                SessionMetadataReader::extract_user_message(&json, prompt_extraction)
            {
                if let Some(cleaned) =
                    SessionMetadataReader::sanitize_prompt_snippet(&user_text, prompt_extraction)
                {
                    self.snippet = Some(cleaned);
                }
            }
        }

        if self.generated_title.is_none() {
            if let Some(rule) = prompt_extraction {
                if let Some(tool_title) =
                    SessionMetadataReader::extract_tool_result_title(&json, rule)
                {
                    self.generated_title = Some(tool_title);
                }
            }
        }

        if self.custom_title.is_none()
            || self.generated_title.is_none()
            || self.summary.is_none()
        {
            SessionMetadataReader::accumulate_title(
                &json,
                &mut self.custom_title,
                &mut self.generated_title,
                &mut self.summary,
            );
        }
    }
}

pub(crate) fn file_name_str(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub(crate) fn join_non_empty(parts: &[Option<&str>], sep: &str) -> String {
    let mut out = String::new();
    for p in parts.iter().flatten() {
        if p.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push_str(sep);
        }
        out.push_str(p);
    }
    out
}

pub(crate) fn is_uuid_string(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn trim_cr(slice: &[u8]) -> &[u8] {
    slice.strip_suffix(b"\r").unwrap_or(slice)
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn parse_local_file_uri(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let path_part = if let Some(after_localhost) = rest.strip_prefix("localhost/") {
        format!("/{after_localhost}")
    } else if rest.starts_with('/') {
        rest.to_string()
    } else {
        // Reject non-local host (e.g. file://remote-host/share)
        return None;
    };
    let decoded = percent_decode(&path_part)?;
    // On Windows file:///C:/foo -> strip leading '/' before drive letter
    let bytes = decoded.as_bytes();
    if bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && bytes[3] == b'/'
    {
        Some(decoded[1..].to_string())
    } else {
        Some(decoded)
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn strip_suffix_ignore_ascii_case<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let start = s.len().checked_sub(suffix.len())?;
    (s.is_char_boundary(start) && s[start..].eq_ignore_ascii_case(suffix)).then_some(&s[..start])
}
