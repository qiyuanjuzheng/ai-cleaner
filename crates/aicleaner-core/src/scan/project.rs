use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::models::{
    CleanableItem, CleanupRecommendation, RuleSafetyProfile, ScanCategory, SessionProjectEvidence,
    WorktreeDirectoryIdentity,
};
use crate::platform::{
    FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformKind, PlatformPath,
};
use crate::rules::{AIClientProfile, BuiltInCatalog, ProjectSpaceHint};
use crate::safety::SafetyGuard;
use crate::scan::worktree::GitWorktreeService;
use crate::utilities::CoreTextCompare;

// MARK: - SessionProjectID & ProjectSessionCatalog (1:1 port of Swift ProjectSession.swift)

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SessionProjectID {
    Workspace(String),
    Unidentified,
}

impl SessionProjectID {
    pub fn workspace_path(&self) -> Option<&str> {
        match self {
            Self::Workspace(p) => Some(p.as_str()),
            Self::Unidentified => None,
        }
    }

    pub fn name(&self) -> String {
        let Some(workspace_path) = self.workspace_path() else {
            return "未识别项目".to_string();
        };
        let last = PlatformPath::last_path_component(workspace_path);
        if last.eq_ignore_ascii_case("workdir") {
            if let Some(task_dir) = PlatformPath::parent(workspace_path) {
                let raw_task_name = PlatformPath::last_path_component(&task_dir);
                if raw_task_name.is_empty() || raw_task_name == "/" {
                    return last;
                }
                let task_label = Self::format_task_label(&raw_task_name);
                if let Some(project_dir) = PlatformPath::parent(&task_dir) {
                    let raw_project = PlatformPath::last_path_component(&project_dir);
                    if let Some(cleaned_project) = Self::clean_workspace_project_slug(&raw_project)
                    {
                        if cleaned_project.to_lowercase() != task_label.to_lowercase() {
                            return format!("{cleaned_project} · {task_label}");
                        }
                    }
                }
                return task_label;
            }
        }
        // 日期分桶会话工作目录（如 `~/Documents/Codex/2026-12-01/new-chat` → `2026-12-01 · new-chat`）
        if let Some(parent_dir) = PlatformPath::parent(workspace_path) {
            if !PlatformPath::is_root(&parent_dir) {
                let parent_name = PlatformPath::last_path_component(&parent_dir);
                if Self::is_date_bucket_directory_name(&parent_name) {
                    return format!("{parent_name} · {last}");
                }
            }
        }
        last
    }

    /// 判断目录名是否为 `YYYY-MM-DD` 日期分桶（如 `2026-12-01`）。
    pub fn is_date_bucket_directory_name(name: &str) -> bool {
        let bytes = name.as_bytes();
        if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
            return false;
        }
        [0, 1, 2, 3, 5, 6, 8, 9]
            .iter()
            .all(|&idx| bytes[idx].is_ascii_digit())
    }

    pub fn format_task_label(raw_task: &str) -> String {
        let trimmed = raw_task.trim();
        if trimmed.is_empty() {
            return raw_task.to_string();
        }
        // 识别 Multica Issue 任务目录（如 `aicl-23-e58b0856110a` → `AICL-23`）
        let base = if let Some(dash_idx) = trimmed.rfind('-') {
            let suffix = &trimmed[dash_idx + 1..];
            if (8..=16).contains(&suffix.len()) && suffix.bytes().all(|b| b.is_ascii_hexdigit()) {
                &trimmed[..dash_idx]
            } else {
                trimmed
            }
        } else {
            trimmed
        };
        let parts: Vec<&str> = base.split('-').collect();
        if parts.len() == 2
            && !parts[0].is_empty()
            && parts[0].chars().count() <= 12
            && parts[0].chars().all(char::is_alphabetic)
            && !parts[1].is_empty()
            && parts[1].chars().all(char::is_numeric)
        {
            return format!("{}-{}", parts[0].to_uppercase(), parts[1]);
        }
        trimmed.to_string()
    }

    pub fn clean_workspace_project_slug(name: &str) -> Option<String> {
        let trimmed = name.trim();
        if trimmed.is_empty() || trimmed == "/" || trimmed.starts_with('.') {
            return None;
        }
        if let Some(dash_idx) = trimmed.rfind('-') {
            let suffix = &trimmed[dash_idx + 1..];
            if (8..=16).contains(&suffix.len()) && suffix.bytes().all(|b| b.is_ascii_hexdigit()) {
                let prefix = &trimmed[..dash_idx];
                if !prefix.is_empty() {
                    return Some(prefix.to_string());
                }
            }
        }
        Some(trimmed.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionProject {
    pub id: SessionProjectID,
    pub sessions: Vec<CleanableItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SessionKey {
    client_id: String,
    session_id: String,
}

impl SessionKey {
    fn from_item(item: &CleanableItem) -> Option<Self> {
        let id = item.exact_session_id.as_ref()?;
        Some(Self {
            client_id: item.client_id.clone(),
            session_id: id.clone(),
        })
    }
}

/// Resolves only exact client/session IDs. Display names never establish ownership.
#[derive(Debug, Clone)]
pub struct ProjectSessionCatalog {
    owned_locations: HashMap<String, Vec<PathBuf>>,
    project_ids_by_item_id: HashMap<String, SessionProjectID>,
    artifact_keys_by_session_id: HashMap<String, SessionKey>,
    artifacts_by_key: HashMap<SessionKey, Vec<CleanableItem>>,
    workspace_paths: ProjectLocationMatcher,
    pub projects: Vec<SessionProject>,
}

impl ProjectSessionCatalog {
    pub fn from_items(items: &[CleanableItem]) -> Self {
        let mut sessions: Vec<CleanableItem> = items
            .iter()
            .filter(|i| i.category == ScanCategory::Sessions && !i.is_session_artifact)
            .cloned()
            .collect();
        sessions.sort_by(|lhs, rhs| {
            let lhs_ts = lhs
                .cleanup_snapshot
                .as_ref()
                .and_then(|s| s.modified_at)
                .unwrap_or(FileTimestamp::new(i64::MIN, 0));
            let rhs_ts = rhs
                .cleanup_snapshot
                .as_ref()
                .and_then(|s| s.modified_at)
                .unwrap_or(FileTimestamp::new(i64::MIN, 0));
            rhs_ts.cmp(&lhs_ts).then_with(|| lhs.id.cmp(&rhs.id))
        });

        let mut evidence_by_key: HashMap<SessionKey, SessionProjectEvidence> = HashMap::new();
        for item in items {
            let (Some(key), Some(evidence)) = (SessionKey::from_item(item), item.project_evidence.as_ref())
            else {
                continue;
            };
            let merged = SessionProjectEvidence::merging(evidence_by_key.get(&key), Some(evidence));
            if let Some(m) = merged {
                evidence_by_key.insert(key, m);
            }
        }

        let mut groups: HashMap<SessionProjectID, Vec<CleanableItem>> = HashMap::new();
        let mut project_ids: HashMap<String, SessionProjectID> = HashMap::new();
        let mut keys_by_session_id: HashMap<String, SessionKey> = HashMap::new();
        let mut locations: HashMap<String, Vec<PathBuf>> = HashMap::new();

        for session in sessions {
            let key = SessionKey::from_item(&session);
            let evidence = key.as_ref().and_then(|k| evidence_by_key.get(k));
            let path = if matches!(evidence, Some(SessionProjectEvidence::Conflict)) {
                None
            } else {
                session.project_evidence.as_ref().and_then(SessionProjectEvidence::path).map(ToString::to_string)
            };
            let project = path
                .as_ref()
                .map(|p| SessionProjectID::Workspace(p.clone()))
                .unwrap_or(SessionProjectID::Unidentified);
            if let Some(ref p) = path {
                locations.entry(p.clone()).or_default().push(session.path.clone());
                project_ids.insert(session.id.clone(), project.clone());
            }
            if let Some(k) = key {
                if !matches!(evidence, Some(SessionProjectEvidence::Conflict))
                    && evidence.and_then(SessionProjectEvidence::path) == path.as_deref()
                {
                    keys_by_session_id.insert(session.id.clone(), k);
                }
            }
            groups.entry(project).or_default().push(session);
        }

        let mut artifacts: HashMap<SessionKey, Vec<CleanableItem>> = HashMap::new();
        for item in items.iter().filter(|i| i.is_session_artifact) {
            let Some(key) = SessionKey::from_item(item) else {
                continue;
            };
            let evidence = evidence_by_key.get(&key);
            if matches!(evidence, Some(SessionProjectEvidence::Conflict)) {
                continue;
            }
            if let Some(path) = evidence.and_then(SessionProjectEvidence::path) {
                locations
                    .entry(path.to_string())
                    .or_default()
                    .push(item.path.clone());
                project_ids.insert(item.id.clone(), SessionProjectID::Workspace(path.to_string()));
            }
            artifacts.entry(key).or_default().push(item.clone());
        }

        let workspace_urls: Vec<PathBuf> = locations
            .keys()
            .map(|k| PlatformPath::to_path_buf(k))
            .collect();
        let workspace_paths = ProjectLocationMatcher::new(&workspace_urls, None, &[], HashSet::new());

        let mut projects: Vec<SessionProject> = groups
            .into_iter()
            .map(|(id, sessions)| SessionProject { id, sessions })
            .collect();
        projects.sort_by(|lhs, rhs| {
            if lhs.id == SessionProjectID::Unidentified && rhs.id != SessionProjectID::Unidentified {
                return Ordering::Greater;
            }
            if lhs.id != SessionProjectID::Unidentified && rhs.id == SessionProjectID::Unidentified {
                return Ordering::Less;
            }
            let lhs_name = lhs.id.name();
            let rhs_name = rhs.id.name();
            if lhs_name.to_lowercase() != rhs_name.to_lowercase() || lhs_name != rhs_name {
                return CoreTextCompare::natural_cmp(&lhs_name, &rhs_name);
            }
            lhs.id
                .workspace_path()
                .unwrap_or("")
                .cmp(rhs.id.workspace_path().unwrap_or(""))
        });

        Self {
            owned_locations: locations,
            project_ids_by_item_id: project_ids,
            artifact_keys_by_session_id: keys_by_session_id,
            artifacts_by_key: artifacts,
            workspace_paths,
            projects,
        }
    }

    pub fn artifacts_for(&self, session: &CleanableItem) -> &[CleanableItem] {
        let Some(key) = self.artifact_keys_by_session_id.get(&session.id) else {
            return &[];
        };
        self.artifacts_by_key
            .get(key)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub fn project_id_for(&self, item: &CleanableItem) -> SessionProjectID {
        self.project_ids_by_item_id
            .get(&item.id)
            .cloned()
            .unwrap_or(SessionProjectID::Unidentified)
    }

    pub fn protection(
        &self,
        projects: &HashSet<String>,
        project_space_index: &ProjectSpaceIndex,
        protected_project_spaces: &HashMap<String, HashSet<String>>,
        platform: Option<&dyn PlatformAdapter>,
    ) -> ProjectLocationMatcher {
        let mut urls: Vec<PathBuf> = Vec::new();
        for p in projects {
            if let Some(owned) = self.owned_locations.get(p) {
                urls.extend(owned.iter().cloned());
            }
        }
        let mut protected_workspace_strings: HashSet<String> = projects.clone();
        let mut protected_item_ids: HashSet<String> = HashSet::new();

        for (wire_id, stored_checkouts) in protected_project_spaces {
            protected_workspace_strings.extend(stored_checkouts.iter().cloned());
            if let Some(project) = project_space_index.project_for_wire_value(wire_id) {
                if *project != ProjectSpaceID::Unidentified {
                    protected_item_ids.extend(project_space_index.item_ids(project).iter().cloned());
                    urls.extend(project_space_index.item_paths(project).iter().cloned());
                    if let Some(meta) = project_space_index.metadata(project) {
                        protected_workspace_strings.extend(meta.checkout_paths.iter().cloned());
                        if let Some(ref display_path) = meta.display_path {
                            protected_workspace_strings.insert(display_path.clone());
                        }
                    }
                }
            }
        }

        let protected_workspaces: Vec<PathBuf> = protected_workspace_strings
            .into_iter()
            .filter(|path| PlatformPath::is_absolute(path) && !path.contains('\0'))
            .map(|path| PlatformPath::to_path_buf(&path))
            .collect();

        ProjectLocationMatcher::new(&urls, platform, &protected_workspaces, protected_item_ids)
    }

    pub fn would_remove_workspace(
        &self,
        item: &CleanableItem,
        platform: Option<&dyn PlatformAdapter>,
    ) -> bool {
        self.workspace_paths.contains_at_or_below(&item.path, platform)
    }
}

#[derive(Debug, Clone)]
pub struct ProjectLocationMatcher {
    paths: HashSet<String>,
    ancestors: HashSet<String>,
    case_insensitive: bool,
    protected_workspace_paths: HashSet<String>,
    protected_item_ids: HashSet<String>,
}

impl ProjectLocationMatcher {
    pub fn new(
        urls: &[PathBuf],
        platform: Option<&dyn PlatformAdapter>,
        protected_workspaces: &[PathBuf],
        protected_item_ids: HashSet<String>,
    ) -> Self {
        let case_insensitive = platform
            .map(|p| p.paths_are_case_insensitive())
            .unwrap_or_else(Self::default_case_insensitive);

        let mut paths = HashSet::new();
        let mut ancestors = HashSet::new();
        for url in urls {
            for variant in Self::path_variants(url, platform, case_insensitive) {
                if paths.insert(variant.clone()) {
                    PlatformPath::for_each_ancestor(&variant, |anc| {
                        ancestors.insert(anc.to_string());
                    });
                }
            }
        }

        let mut protected_workspace_paths = HashSet::new();
        for ws in protected_workspaces {
            for variant in Self::path_variants(ws, platform, case_insensitive) {
                protected_workspace_paths.insert(variant);
            }
        }

        Self {
            paths,
            ancestors,
            case_insensitive,
            protected_workspace_paths,
            protected_item_ids,
        }
    }

    pub fn blocks(&self, item: &CleanableItem, platform: Option<&dyn PlatformAdapter>) -> bool {
        if self.protected_item_ids.contains(&item.id) {
            return true;
        }
        if item.safety_profile == RuleSafetyProfile::RepoWorktree
            && !self.protected_workspace_paths.is_empty()
        {
            if let Some(path) = item.project_evidence.as_ref().and_then(SessionProjectEvidence::path) {
                let repo = PlatformPath::to_path_buf(path);
                let variants = Self::path_variants(&repo, platform, self.case_insensitive);
                if !self.protected_workspace_paths.is_disjoint(&variants) {
                    return true;
                }
            }
        }
        if self.paths.is_empty() {
            return false;
        }
        for path in Self::path_variants(&item.path, platform, self.case_insensitive) {
            if self.paths.contains(&path) || self.ancestors.contains(&path) {
                return true;
            }
            let mut inside_protected_item = false;
            PlatformPath::for_each_ancestor(&path, |anc| {
                if self.paths.contains(anc) {
                    inside_protected_item = true;
                }
            });
            if inside_protected_item {
                return true;
            }
        }
        false
    }

    pub fn contains_at_or_below(
        &self,
        url: &Path,
        platform: Option<&dyn PlatformAdapter>,
    ) -> bool {
        if self.paths.is_empty() {
            return false;
        }
        Self::path_variants(url, platform, self.case_insensitive)
            .iter()
            .any(|p| self.paths.contains(p) || self.ancestors.contains(p))
    }

    const fn default_case_insensitive() -> bool {
        !cfg!(target_os = "linux")
    }

    fn path_variants(
        url: &Path,
        platform: Option<&dyn PlatformAdapter>,
        case_insensitive: bool,
    ) -> HashSet<String> {
        let host = HostPlatformAdapter::new();
        let adapter: &dyn PlatformAdapter = platform.unwrap_or(&host);
        let temp_normalized = SafetyGuard::normalize_temp_path(url, adapter);
        let raw = PlatformPath::normalize_path(&temp_normalized);
        let resolved_buf = adapter.resolve_symlinks(&temp_normalized);
        let resolved = PlatformPath::normalize_path(&resolved_buf);
        let mut variants = HashSet::new();
        variants.insert(PlatformPath::normalize_path(url));
        variants.insert(raw);
        variants.insert(resolved.clone());

        let volume_case_insensitive = match platform {
            Some(p) => !p.volume_is_case_sensitive(Path::new(&resolved)),
            None => case_insensitive,
        };
        if volume_case_insensitive {
            let lowered: Vec<String> = variants.iter().map(|v| v.to_lowercase()).collect();
            variants.extend(lowered);
        }
        variants
    }
}

// MARK: - ProjectSpaceIndex & ProjectSpaceSummary (1:1 port of Swift ProjectSpaceIndex/Summary.swift)

/// 项目空间归属标识：按已验证的本地 Git 仓库共享管理目录或规范化工作区路径聚合，否则归入未识别分组。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ProjectSpaceID {
    Git(String),
    Workspace(String),
    Unidentified,
}

impl ProjectSpaceID {
    pub fn wire_value(&self) -> String {
        match self {
            Self::Git(path) => format!("git:{path}"),
            Self::Workspace(path) => format!("workspace:{path}"),
            Self::Unidentified => "unidentified".to_string(),
        }
    }

    pub fn display_path(&self) -> Option<String> {
        match self {
            Self::Git(common_git_dir) => {
                let normalized = PlatformPath::normalize(common_git_dir);
                if PlatformPath::last_path_component(&normalized).eq_ignore_ascii_case(".git") {
                    if let Some(parent) = PlatformPath::parent(&normalized) {
                        return Some(parent);
                    }
                }
                Some(normalized)
            }
            Self::Workspace(path) => Some(PlatformPath::normalize(path)),
            Self::Unidentified => None,
        }
    }

    pub fn display_name(&self) -> String {
        match self.display_path() {
            Some(path) => SessionProjectID::Workspace(path).name(),
            None => "未识别项目".to_string(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectSpaceItemKind {
    Session,
    TaskWorkspace,
    Worktree,
}

impl ProjectSpaceItemKind {
    pub const fn sort_rank(self) -> u8 {
        match self {
            Self::Session => 0,
            Self::TaskWorkspace => 1,
            Self::Worktree => 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectSpaceMetadata {
    pub display_path: Option<String>,
    pub name: String,
    pub checkout_paths: Vec<String>,
    pub is_ephemeral: bool,
}

impl ProjectSpaceMetadata {
    pub fn new(
        display_path: Option<String>,
        name: Option<String>,
        checkout_paths: Vec<String>,
        is_ephemeral: bool,
    ) -> Self {
        let resolved_name = name.unwrap_or_else(|| {
            display_path
                .as_deref()
                .map(|p| SessionProjectID::Workspace(p.to_string()).name())
                .unwrap_or_else(|| "未识别项目".to_string())
        });
        Self {
            display_path,
            name: resolved_name,
            checkout_paths,
            is_ephemeral,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectSpaceProtectionState {
    None,
    Partial,
    Full,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectSpaceKind {
    GitRepo,
    Workspace,
    Ephemeral,
    Unidentified,
}

/// 项目空间列表条目摘要：基于有效展示条目派生的去重空间统计。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectSpaceSummary {
    pub id: ProjectSpaceID,
    pub name: String,
    pub display_path: Option<String>,
    pub identified_bytes: i64,
    pub recommended_bytes: i64,
    pub space_kind: ProjectSpaceKind,
    pub client_ids: Vec<String>,
    pub item_count: usize,
    pub session_count: usize,
    pub task_workspace_count: usize,
    pub worktree_count: usize,
}

/// Result returned by a Git/workspace resolver callback for `ProjectSpaceIndex::build_from_items`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectSpaceResolution {
    pub id: ProjectSpaceID,
    pub root_path: Option<String>,
    pub is_main_repo: bool,
}

impl ProjectSpaceResolution {
    pub fn fallback_workspace(raw_path: &str) -> Self {
        if !PlatformPath::is_absolute(raw_path) || raw_path.contains('\0') {
            return Self {
                id: ProjectSpaceID::Unidentified,
                root_path: None,
                is_main_repo: false,
            };
        }
        let normalized = PlatformPath::normalize(raw_path);
        Self {
            id: ProjectSpaceID::Workspace(normalized.clone()),
            root_path: Some(normalized),
            is_main_repo: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ScopedHint {
    hint: ProjectSpaceHint,
    client_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ContainerKey {
    comparable_path: String,
    source: ScopedHint,
}

/// 基于一次扫描的原始证据构建项目归属索引。只使用扫描内已知工作区和已登记的 Git 信息，不做越界或跨符号链接探测。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ProjectSpaceIndex {
    project_by_item_id: HashMap<String, ProjectSpaceID>,
    kind_by_item_id: HashMap<String, ProjectSpaceItemKind>,
    metadata_by_project: HashMap<ProjectSpaceID, ProjectSpaceMetadata>,
    paths_by_project: HashMap<ProjectSpaceID, Vec<PathBuf>>,
    projects_by_wire_value: HashMap<String, ProjectSpaceID>,
    item_ids_by_project: HashMap<ProjectSpaceID, HashSet<String>>,
}

impl ProjectSpaceIndex {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn new(
        project_by_item_id: HashMap<String, ProjectSpaceID>,
        kind_by_item_id: HashMap<String, ProjectSpaceItemKind>,
        metadata_by_project: HashMap<ProjectSpaceID, ProjectSpaceMetadata>,
        paths_by_project: HashMap<ProjectSpaceID, Vec<PathBuf>>,
    ) -> Self {
        let mut projects_by_wire_value = HashMap::new();
        let mut item_ids_by_project: HashMap<ProjectSpaceID, HashSet<String>> = HashMap::new();
        for (item_id, project) in &project_by_item_id {
            projects_by_wire_value.insert(project.wire_value(), project.clone());
            item_ids_by_project
                .entry(project.clone())
                .or_default()
                .insert(item_id.clone());
        }
        for project in metadata_by_project.keys() {
            projects_by_wire_value.insert(project.wire_value(), project.clone());
        }
        Self {
            project_by_item_id,
            kind_by_item_id,
            metadata_by_project,
            paths_by_project,
            projects_by_wire_value,
            item_ids_by_project,
        }
    }

    /// Two-pass project-space builder mirroring Swift `RepoWorktreeScanner.projectSpaceIndex`.
    /// Callers supply `resolve_path` to plug in Git worktree/repo resolution (or `ProjectSpaceResolution::fallback_workspace`).
    pub fn build_from_items<F, C>(
        items: &[CleanableItem],
        profiles: &[AIClientProfile],
        platform: &dyn PlatformAdapter,
        mut is_cancelled: C,
        mut resolve_path: F,
    ) -> Self
    where
        F: FnMut(&str) -> ProjectSpaceResolution,
        C: FnMut() -> bool,
    {
        fn is_attributable(item: &CleanableItem) -> bool {
            item.category == ScanCategory::Sessions
                || item.is_session_artifact
                || item.worktree_subpath.is_some()
        }

        fn classify_kind(item: &CleanableItem) -> ProjectSpaceItemKind {
            if item.worktree_subpath.is_some() {
                ProjectSpaceItemKind::Worktree
            } else if item.is_session_artifact
                || item.safety_profile == RuleSafetyProfile::EphemeralWorkspace
            {
                ProjectSpaceItemKind::TaskWorkspace
            } else {
                ProjectSpaceItemKind::Session
            }
        }

        let mut evidence_by_key: HashMap<SessionKey, SessionProjectEvidence> = HashMap::new();
        for item in items {
            let (Some(key), Some(evidence)) = (SessionKey::from_item(item), item.project_evidence.as_ref())
            else {
                continue;
            };
            if let Some(merged) =
                SessionProjectEvidence::merging(evidence_by_key.get(&key), Some(evidence))
            {
                evidence_by_key.insert(key, merged);
            }
        }

        let mut resolution_cache: HashMap<String, ProjectSpaceResolution> = HashMap::new();
        let mut resolve_cached = |raw: &str| -> ProjectSpaceResolution {
            if let Some(cached) = resolution_cache.get(raw) {
                return cached.clone();
            }
            let res = resolve_path(raw);
            resolution_cache.insert(raw.to_string(), res.clone());
            res
        };

        let mut project_by_item_id: HashMap<String, ProjectSpaceID> = HashMap::new();
        let mut kind_by_item_id: HashMap<String, ProjectSpaceItemKind> = HashMap::new();
        let mut checkout_paths_by_project: HashMap<ProjectSpaceID, BTreeSet<String>> =
            HashMap::new();
        let mut paths_by_project: HashMap<ProjectSpaceID, Vec<PathBuf>> = HashMap::new();
        let mut preferred_display_path_by_project: HashMap<ProjectSpaceID, String> = HashMap::new();
        let mut preferred_display_name_by_project: HashMap<ProjectSpaceID, String> = HashMap::new();

        let trusted_hints = BuiltInCatalog::project_space_hints(platform.platform());
        let global_hints: Vec<ScopedHint> = trusted_hints
            .iter()
            .cloned()
            .map(|hint| ScopedHint {
                hint,
                client_id: None,
            })
            .collect();
        let local_hints_by_client: HashMap<String, Vec<ScopedHint>> = profiles
            .iter()
            .map(|profile| {
                let hints = profile
                    .project_space_hints
                    .iter()
                    .filter(|h| !trusted_hints.contains(h))
                    .cloned()
                    .map(|hint| ScopedHint {
                        hint,
                        client_id: Some(profile.id.clone()),
                    })
                    .collect();
                (profile.id.clone(), hints)
            })
            .collect();

        struct PendingItem<'a> {
            item: &'a CleanableItem,
            resolved: ProjectSpaceResolution,
            container: Option<(ContainerKey, String, String)>,
            local_hints: Vec<ScopedHint>,
        }

        let mut pending_items: Vec<PendingItem<'_>> = Vec::with_capacity(items.len());
        let mut git_project_by_container: HashMap<ContainerKey, ProjectSpaceID> = HashMap::new();
        let mut ephemeral_projects: HashSet<ProjectSpaceID> = HashSet::new();

        let case_insensitive = platform.paths_are_case_insensitive();
        let locate_container = |candidate: &str,
                                local_hints: &[ScopedHint]|
         -> Option<(ContainerKey, String, String)> {
            for source in global_hints.iter().chain(local_hints.iter()) {
                if let Some((path, name)) = source.hint.workspace_container(candidate) {
                    let key = ContainerKey {
                        comparable_path: PlatformPath::comparison_key(&path, case_insensitive),
                        source: source.clone(),
                    };
                    return Some((key, path, name));
                }
            }
            None
        };

        for item in items {
            if is_cancelled() {
                break;
            }
            if !is_attributable(item) {
                continue;
            }
            let kind = classify_kind(item);
            kind_by_item_id.insert(item.id.clone(), kind);

            let key = SessionKey::from_item(item);
            let key_evidence = key.as_ref().and_then(|k| evidence_by_key.get(k));

            let path: Option<&str> = if matches!(key_evidence, Some(SessionProjectEvidence::Conflict))
            {
                None
            } else if let Some(key_path) = key_evidence.and_then(SessionProjectEvidence::path) {
                Some(key_path)
            } else {
                item.project_evidence
                    .as_ref()
                    .and_then(SessionProjectEvidence::path)
            };

            let Some(path) = path else {
                project_by_item_id.insert(item.id.clone(), ProjectSpaceID::Unidentified);
                continue;
            };

            let resolved = resolve_cached(path);
            let local_hints = local_hints_by_client
                .get(&item.client_id)
                .cloned()
                .unwrap_or_default();
            let normalized_path = PlatformPath::normalize(path);
            let item_path = PlatformPath::normalize_path(&SafetyGuard::normalize_temp_path(
                &item.path,
                platform,
            ));

            let container = locate_container(&normalized_path, &local_hints)
                .or_else(|| locate_container(&item_path, &local_hints));

            if let Some((ref container_key, ref container_path, ref container_name)) = container {
                if let ProjectSpaceID::Git(ref common_git_dir) = resolved.id {
                    if container_key
                        .source
                        .hint
                        .matches_bare_repository(common_git_dir)
                    {
                        git_project_by_container.insert(container_key.clone(), resolved.id.clone());
                        preferred_display_path_by_project
                            .insert(resolved.id.clone(), container_path.clone());
                        preferred_display_name_by_project
                            .insert(resolved.id.clone(), container_name.clone());
                        ephemeral_projects.insert(resolved.id.clone());
                    }
                }
            }

            pending_items.push(PendingItem {
                item,
                resolved,
                container,
                local_hints,
            });
        }

        // On Windows, unify `ProjectSpaceID::Git` paths that refer to the exact same symlink-free
        // `.git` directory via 8.3 short-name vs long-name aliases (e.g. `RUNNER~1` vs `runneradmin`
        // emitted by Git for Windows), preferring paths anchored under `platform.home_directory()`.
        if platform.platform() == PlatformKind::Windows {
            let mut by_dir_id: HashMap<WorktreeDirectoryIdentity, BTreeSet<String>> = HashMap::new();
            for entry in &pending_items {
                if let ProjectSpaceID::Git(ref common_path) = entry.resolved.id {
                    let fs_path = PlatformPath::to_path_buf(common_path);
                    if let Some(dir_id) =
                        GitWorktreeService::directory_identity_for(platform, &fs_path)
                    {
                        by_dir_id
                            .entry(dir_id)
                            .or_default()
                            .insert(common_path.clone());
                    }
                }
            }
            let home_norm = PlatformPath::normalize_path(&platform.home_directory());
            let mut remap: HashMap<String, String> = HashMap::new();
            for paths in by_dir_id.values() {
                if paths.len() <= 1 {
                    continue;
                }
                let winner = paths
                    .iter()
                    .min_by(|a, b| {
                        let a_in_home =
                            PlatformPath::is_equal_or_descendant(a, &home_norm, true);
                        let b_in_home =
                            PlatformPath::is_equal_or_descendant(b, &home_norm, true);
                        b_in_home
                            .cmp(&a_in_home)
                            .then_with(|| a.contains('~').cmp(&b.contains('~')))
                            .then_with(|| a.cmp(b))
                    })
                    .cloned();
                if let Some(winner) = winner {
                    for p in paths {
                        if *p != winner {
                            remap.insert(p.clone(), winner.clone());
                        }
                    }
                }
            }
            if !remap.is_empty() {
                let rewrite_id = |id: &ProjectSpaceID| -> ProjectSpaceID {
                    match id {
                        ProjectSpaceID::Git(p) => remap
                            .get(p)
                            .map(|w| ProjectSpaceID::Git(w.clone()))
                            .unwrap_or_else(|| id.clone()),
                        other => other.clone(),
                    }
                };
                for entry in &mut pending_items {
                    if let ProjectSpaceID::Git(ref p) = entry.resolved.id {
                        if let Some(winner) = remap.get(p) {
                            entry.resolved.id = ProjectSpaceID::Git(winner.clone());
                            if entry.resolved.is_main_repo
                                && PlatformPath::last_path_component(winner)
                                    .eq_ignore_ascii_case(".git")
                            {
                                entry.resolved.root_path = PlatformPath::parent(winner);
                            }
                        }
                    }
                }
                for val in git_project_by_container.values_mut() {
                    *val = rewrite_id(val);
                }
                let remap_map = |map: &mut HashMap<ProjectSpaceID, String>| {
                    let old = std::mem::take(map);
                    for (k, v) in old {
                        map.entry(rewrite_id(&k)).or_insert(v);
                    }
                };
                remap_map(&mut preferred_display_path_by_project);
                remap_map(&mut preferred_display_name_by_project);
                ephemeral_projects = ephemeral_projects.iter().map(rewrite_id).collect();
            }
        }

        for entry in pending_items {
            let item = entry.item;
            let mut project_id = entry.resolved.id;
            let mut root_path = entry.resolved.root_path;
            let is_main_repo = entry.resolved.is_main_repo;

            if let Some((ref container_key, ref container_path, ref container_name)) = entry.container
            {
                if matches!(project_id, ProjectSpaceID::Workspace(_)) {
                    if let Some(git_project) = git_project_by_container.get(container_key) {
                        project_id = git_project.clone();
                        if root_path.is_none() {
                            root_path = Some(container_path.clone());
                        }
                    } else {
                        project_id = ProjectSpaceID::Workspace(container_path.clone());
                        root_path = Some(container_path.clone());
                        preferred_display_path_by_project
                            .insert(project_id.clone(), container_path.clone());
                        preferred_display_name_by_project
                            .insert(project_id.clone(), container_name.clone());
                    }
                }
            }

            if let ProjectSpaceID::Workspace(ref path) = project_id {
                if entry
                    .local_hints
                    .iter()
                    .any(|s| s.hint.matches_workspace(path))
                {
                    ephemeral_projects.insert(project_id.clone());
                }
            }

            project_by_item_id.insert(item.id.clone(), project_id.clone());
            if project_id != ProjectSpaceID::Unidentified {
                paths_by_project
                    .entry(project_id.clone())
                    .or_default()
                    .push(item.path.clone());
                if let Some(root) = root_path {
                    checkout_paths_by_project
                        .entry(project_id.clone())
                        .or_default()
                        .insert(root.clone());
                    if is_main_repo && !preferred_display_path_by_project.contains_key(&project_id) {
                        preferred_display_path_by_project.insert(project_id.clone(), root);
                    }
                }
                if let Some((_, ref container_path, _)) = entry.container {
                    checkout_paths_by_project
                        .entry(project_id.clone())
                        .or_default()
                        .insert(container_path.clone());
                }
            }
        }

        let mut metadata_by_project: HashMap<ProjectSpaceID, ProjectSpaceMetadata> = HashMap::new();
        for (project, paths) in checkout_paths_by_project {
            let sorted_paths: Vec<String> = paths.into_iter().collect();
            let display_path = match &project {
                ProjectSpaceID::Git(common_git_dir) => {
                    let normalized_common = PlatformPath::normalize(common_git_dir);
                    if PlatformPath::last_path_component(&normalized_common)
                        .eq_ignore_ascii_case(".git")
                    {
                        PlatformPath::parent(&normalized_common).or_else(|| {
                            preferred_display_path_by_project
                                .get(&project)
                                .cloned()
                                .or_else(|| sorted_paths.first().cloned())
                                .or_else(|| project.display_path())
                        })
                    } else {
                        preferred_display_path_by_project
                            .get(&project)
                            .cloned()
                            .or_else(|| sorted_paths.first().cloned())
                            .or_else(|| project.display_path())
                    }
                }
                ProjectSpaceID::Workspace(workspace_path) => preferred_display_path_by_project
                    .get(&project)
                    .cloned()
                    .or_else(|| Some(workspace_path.clone())),
                ProjectSpaceID::Unidentified => None,
            };
            metadata_by_project.insert(
                project.clone(),
                ProjectSpaceMetadata::new(
                    display_path,
                    preferred_display_name_by_project.get(&project).cloned(),
                    sorted_paths,
                    ephemeral_projects.contains(&project),
                ),
            );
        }

        if project_by_item_id
            .values()
            .any(|p| *p == ProjectSpaceID::Unidentified)
        {
            metadata_by_project.insert(
                ProjectSpaceID::Unidentified,
                ProjectSpaceMetadata::new(None, Some("未识别项目".to_string()), Vec::new(), false),
            );
        }

        Self::new(
            project_by_item_id,
            kind_by_item_id,
            metadata_by_project,
            paths_by_project,
        )
    }

    pub fn project_for_item_id(&self, id: &str) -> Option<&ProjectSpaceID> {
        self.project_by_item_id.get(id)
    }

    pub fn project_for_wire_value(&self, wire_value: &str) -> Option<&ProjectSpaceID> {
        self.projects_by_wire_value.get(wire_value)
    }

    pub fn kind_for_item_id(&self, id: &str) -> Option<ProjectSpaceItemKind> {
        self.kind_by_item_id.get(id).copied()
    }

    pub fn metadata(&self, project: &ProjectSpaceID) -> Option<&ProjectSpaceMetadata> {
        self.metadata_by_project.get(project)
    }

    pub fn item_ids(&self, project: &ProjectSpaceID) -> HashSet<String> {
        self.item_ids_by_project
            .get(project)
            .cloned()
            .unwrap_or_default()
    }

    pub fn item_paths(&self, project: &ProjectSpaceID) -> &[PathBuf] {
        self.paths_by_project
            .get(project)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub fn all_projects(&self) -> Vec<ProjectSpaceID> {
        self.projects_by_wire_value.values().cloned().collect()
    }

    /// 计算项目空间的展示保护状态：
    /// - 项目级保护已开启时返回 `Full`；
    /// - 否则依据当前项目成员与旧工作区保护的交集返回 `None` / `Partial` / `Full`。
    pub fn protection_state(
        &self,
        project: &ProjectSpaceID,
        items: &[CleanableItem],
        legacy_protection: &ProjectLocationMatcher,
        protected_project_spaces: &HashMap<String, HashSet<String>>,
        platform: Option<&dyn PlatformAdapter>,
    ) -> ProjectSpaceProtectionState {
        if *project == ProjectSpaceID::Unidentified {
            return ProjectSpaceProtectionState::None;
        }
        if protected_project_spaces.contains_key(&project.wire_value()) {
            return ProjectSpaceProtectionState::Full;
        }
        if items.is_empty() {
            return ProjectSpaceProtectionState::None;
        }
        let protected_count = items
            .iter()
            .filter(|item| legacy_protection.blocks(item, platform))
            .count();
        if protected_count == 0 {
            ProjectSpaceProtectionState::None
        } else if protected_count == items.len() {
            ProjectSpaceProtectionState::Full
        } else {
            ProjectSpaceProtectionState::Partial
        }
    }

    /// 从有效展示条目列表派生按项目聚合的占用统计，并按已识别占用降序、名称与路径稳定排序（未识别分组置末）。
    pub fn summaries(
        &self,
        items: &[CleanableItem],
        platform: Option<&dyn PlatformAdapter>,
    ) -> Vec<ProjectSpaceSummary> {
        let mut grouped: HashMap<&ProjectSpaceID, Vec<CleanableItem>> = HashMap::new();
        for item in items {
            if let Some(project) = self.project_by_item_id.get(&item.id) {
                grouped.entry(project).or_default().push(item.clone());
            }
        }

        let platform_kind = platform
            .map(|p| p.platform())
            .unwrap_or_else(|| HostPlatformAdapter::new().platform());
        let hints = BuiltInCatalog::project_space_hints(platform_kind);

        let mut results: Vec<ProjectSpaceSummary> = grouped
            .into_iter()
            .map(|(project, project_items)| {
                let identified_bytes = Self::deduplicated_bytes(&project_items, platform);
                let recommended_candidates: Vec<CleanableItem> = project_items
                    .iter()
                    .filter(|item| {
                        item.recommendation == CleanupRecommendation::Recommended
                            && item.is_bulk_selectable()
                            && item.hard_protection_reason.is_none()
                    })
                    .cloned()
                    .collect();
                let recommended_bytes =
                    Self::deduplicated_bytes(&recommended_candidates, platform);
                let detail_items = self.items(project, &project_items, platform);

                let mut bytes_by_client: HashMap<String, i64> = HashMap::new();
                let mut session_count = 0usize;
                let mut task_workspace_count = 0usize;
                let mut worktree_count = 0usize;
                for item in &detail_items {
                    *bytes_by_client.entry(item.client_id.clone()).or_insert(0) += item.size_bytes;
                    match self
                        .kind_by_item_id
                        .get(&item.id)
                        .copied()
                        .unwrap_or(ProjectSpaceItemKind::Session)
                    {
                        ProjectSpaceItemKind::Session => session_count += 1,
                        ProjectSpaceItemKind::TaskWorkspace => task_workspace_count += 1,
                        ProjectSpaceItemKind::Worktree => worktree_count += 1,
                    }
                }
                let mut client_entries: Vec<(String, i64)> = bytes_by_client.into_iter().collect();
                client_entries.sort_by(|lhs, rhs| rhs.1.cmp(&lhs.1).then_with(|| lhs.0.cmp(&rhs.0)));
                let ordered_client_ids: Vec<String> =
                    client_entries.into_iter().map(|(id, _)| id).collect();

                let meta = self.metadata_by_project.get(project);
                let display_path = meta
                    .and_then(|m| m.display_path.clone())
                    .or_else(|| project.display_path());
                let name = meta
                    .map(|m| m.name.clone())
                    .unwrap_or_else(|| project.display_name());
                let space_kind = Self::classify_space_kind(
                    project,
                    display_path.as_deref(),
                    meta.map(|m| m.is_ephemeral).unwrap_or(false),
                    &hints,
                );

                ProjectSpaceSummary {
                    id: project.clone(),
                    name,
                    display_path,
                    identified_bytes,
                    recommended_bytes,
                    space_kind,
                    client_ids: ordered_client_ids,
                    item_count: detail_items.len(),
                    session_count,
                    task_workspace_count,
                    worktree_count,
                }
            })
            .collect();

        results.sort_by(|lhs, rhs| {
            if lhs.id == ProjectSpaceID::Unidentified && rhs.id != ProjectSpaceID::Unidentified {
                return Ordering::Greater;
            }
            if lhs.id != ProjectSpaceID::Unidentified && rhs.id == ProjectSpaceID::Unidentified {
                return Ordering::Less;
            }
            if lhs.identified_bytes != rhs.identified_bytes {
                return rhs.identified_bytes.cmp(&lhs.identified_bytes);
            }
            if lhs.name.to_lowercase() != rhs.name.to_lowercase() || lhs.name != rhs.name {
                return CoreTextCompare::natural_cmp(&lhs.name, &rhs.name);
            }
            let lhs_path = lhs.display_path.as_deref().unwrap_or("");
            let rhs_path = rhs.display_path.as_deref().unwrap_or("");
            if lhs_path != rhs_path {
                return CoreTextCompare::case_insensitive_cmp(lhs_path, rhs_path);
            }
            lhs.id.wire_value().cmp(&rhs.id.wire_value())
        });

        results
    }

    /// 返回项目详情的去重有效条目列表：
    /// - 仅对完全相同规范化路径的重复条目选择稳定代表（优先保留带 `worktree_subpath` 的 Worktree 条目）；
    /// - 按 `session` → `taskWorkspace` → `worktree` 分组，组内按体积降序、修改时间降序、ID 升序稳定排列。
    pub fn items(
        &self,
        project: &ProjectSpaceID,
        items: &[CleanableItem],
        platform: Option<&dyn PlatformAdapter>,
    ) -> Vec<CleanableItem> {
        let mut best_by_path: HashMap<String, CleanableItem> = HashMap::new();
        for item in items {
            if self.project_by_item_id.get(&item.id) != Some(project) {
                continue;
            }
            let key = Self::path_deduplication_key(&item.path, platform);
            match best_by_path.get(&key) {
                Some(existing) => {
                    if Self::should_prefer_representative(item, existing) {
                        best_by_path.insert(key, item.clone());
                    }
                }
                None => {
                    best_by_path.insert(key, item.clone());
                }
            }
        }

        let mut list: Vec<CleanableItem> = best_by_path.into_values().collect();
        list.sort_by(|lhs, rhs| {
            let lhs_rank = self
                .kind_by_item_id
                .get(&lhs.id)
                .map(|k| k.sort_rank())
                .unwrap_or(0);
            let rhs_rank = self
                .kind_by_item_id
                .get(&rhs.id)
                .map(|k| k.sort_rank())
                .unwrap_or(0);
            lhs_rank
                .cmp(&rhs_rank)
                .then_with(|| rhs.size_bytes.cmp(&lhs.size_bytes))
                .then_with(|| rhs.modified_at.cmp(&lhs.modified_at))
                .then_with(|| lhs.id.cmp(&rhs.id))
        });
        list
    }

    fn should_prefer_representative(candidate: &CleanableItem, existing: &CleanableItem) -> bool {
        let candidate_is_wt = candidate.worktree_subpath.is_some();
        let existing_is_wt = existing.worktree_subpath.is_some();
        if candidate_is_wt != existing_is_wt {
            return candidate_is_wt;
        }
        let candidate_unlocked = candidate.hard_protection_reason.is_none();
        let existing_unlocked = existing.hard_protection_reason.is_none();
        if candidate_unlocked != existing_unlocked {
            return candidate_unlocked;
        }
        if candidate.size_bytes != existing.size_bytes {
            return candidate.size_bytes > existing.size_bytes;
        }
        candidate.id < existing.id
    }

    pub fn deduplicated_bytes(
        items: &[CleanableItem],
        platform: Option<&dyn PlatformAdapter>,
    ) -> i64 {
        if items.is_empty() {
            return 0;
        }
        let mut keyed: Vec<(&CleanableItem, String)> = items
            .iter()
            .map(|item| (item, Self::path_deduplication_key(&item.path, platform)))
            .collect();
        keyed.sort_by(|lhs, rhs| {
            lhs.1
                .chars()
                .count()
                .cmp(&rhs.1.chars().count())
                .then_with(|| rhs.0.is_directory.cmp(&lhs.0.is_directory))
                .then_with(|| rhs.0.size_bytes.cmp(&lhs.0.size_bytes))
                .then_with(|| lhs.0.id.cmp(&rhs.0.id))
        });

        let mut covered_dirs: HashSet<String> = HashSet::new();
        let mut counted_paths: HashSet<String> = HashSet::new();
        let mut total: i64 = 0;

        for (item, key) in keyed {
            let mut is_covered_by_parent_dir = false;
            PlatformPath::for_each_ancestor(&key, |anc| {
                if covered_dirs.contains(anc) {
                    is_covered_by_parent_dir = true;
                }
            });
            if is_covered_by_parent_dir {
                continue;
            }
            if item.is_directory {
                covered_dirs.insert(key.clone());
            }
            if counted_paths.insert(key) {
                total += item.size_bytes;
            }
        }
        total
    }

    fn path_deduplication_key(url: &Path, platform: Option<&dyn PlatformAdapter>) -> String {
        let host = HostPlatformAdapter::new();
        let adapter: &dyn PlatformAdapter = platform.unwrap_or(&host);
        let normalized = PlatformPath::normalize_path(&SafetyGuard::normalize_temp_path(url, adapter));
        let case_insensitive = match platform {
            Some(p) => !p.volume_is_case_sensitive(url),
            None => !cfg!(target_os = "linux"),
        };
        PlatformPath::comparison_key(&normalized, case_insensitive)
    }

    fn classify_space_kind(
        project: &ProjectSpaceID,
        display_path: Option<&str>,
        is_ephemeral: bool,
        hints: &[ProjectSpaceHint],
    ) -> ProjectSpaceKind {
        match project {
            ProjectSpaceID::Unidentified => ProjectSpaceKind::Unidentified,
            ProjectSpaceID::Git(common_git_dir) => {
                if is_ephemeral || hints.iter().any(|h| h.matches_bare_repository(common_git_dir)) {
                    ProjectSpaceKind::Ephemeral
                } else {
                    ProjectSpaceKind::GitRepo
                }
            }
            ProjectSpaceID::Workspace(path) => {
                let location = display_path.unwrap_or(path.as_str());
                if is_ephemeral
                    || Self::is_system_temp_path(location)
                    || hints.iter().any(|h| h.matches_workspace(location))
                {
                    ProjectSpaceKind::Ephemeral
                } else {
                    ProjectSpaceKind::Workspace
                }
            }
        }
    }

    fn is_system_temp_path(raw_path: &str) -> bool {
        let lower = PlatformPath::normalize(raw_path).to_lowercase();
        if lower.starts_with("/tmp/")
            || lower.starts_with("/private/tmp/")
            || lower.starts_with("/var/tmp/")
            || lower.starts_with("/var/folders/")
        {
            return true;
        }
        if lower.contains("/appdata/local/temp/")
            || lower.ends_with("/appdata/local/temp")
            || lower.contains("/windows/temp/")
            || lower.ends_with("/windows/temp")
        {
            return true;
        }
        false
    }
}
