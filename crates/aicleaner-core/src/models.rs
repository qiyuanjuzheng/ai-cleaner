use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::platform::{FileTimestamp, PlatformAdapter, PlatformPath};
use crate::safety::{FileCleanupSnapshot, TempLockPolicy};

/// Structured additive localization payload mirroring Swift `LocalizedMessage`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct LocalizedMessage {
    pub key: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, LocalizedParam>,
}

impl LocalizedMessage {
    pub fn new(key: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            params: BTreeMap::new(),
        }
    }

    pub fn with_params(
        key: impl Into<String>,
        params: BTreeMap<String, LocalizedParam>,
    ) -> Self {
        Self {
            key: key.into(),
            params,
        }
    }

    pub fn with_param(
        key: impl Into<String>,
        param_key: impl Into<String>,
        value: LocalizedParam,
    ) -> Self {
        let mut params = BTreeMap::new();
        params.insert(param_key.into(), value);
        Self {
            key: key.into(),
            params,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalizedParam {
    String(String),
    Int(i64),
    Message(Box<LocalizedMessage>),
}

/// 清理条目分类（mirrors Swift `ScanCategory`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanCategory {
    Sessions,
    Cache,
    Temporary,
    Logs,
    Custom,
    ProtectedData,
}

impl ScanCategory {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sessions => "sessions",
            Self::Cache => "cache",
            Self::Temporary => "temporary",
            Self::Logs => "logs",
            Self::Custom => "custom",
            Self::ProtectedData => "protectedData",
        }
    }

    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Sessions => "聊天会话",
            Self::Cache => "缓存",
            Self::Temporary => "临时文件",
            Self::Logs => "日志",
            Self::Custom => "其他",
            Self::ProtectedData => "核心保护项",
        }
    }

    pub const fn default_recommendation(self) -> CleanupRecommendation {
        match self {
            Self::Cache | Self::Temporary | Self::Logs => CleanupRecommendation::Recommended,
            Self::Sessions | Self::Custom => CleanupRecommendation::ReviewSuggested,
            Self::ProtectedData => CleanupRecommendation::NotRecommended,
        }
    }
}

/// 条目清理建议等级（mirrors Swift `CleanupRecommendation`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CleanupRecommendation {
    Recommended,
    ReviewSuggested,
    NotRecommended,
}

impl CleanupRecommendation {
    pub const fn is_cleanable(self) -> bool {
        !matches!(self, Self::NotRecommended)
    }

    pub const fn sort_priority(self) -> u8 {
        match self {
            Self::Recommended => 0,
            Self::ReviewSuggested => 1,
            Self::NotRecommended => 2,
        }
    }

    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Recommended => "建议清理",
            Self::ReviewSuggested => "按需清理",
            Self::NotRecommended => "不建议清理",
        }
    }
}

/// 规则的扫描粒度（mirrors Swift `ScanTargetMode`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanTargetMode {
    Directory,
    Children,
    ProjectSessions,
    RecursiveFiles,
    TaskWorkspaces,
}

/// 规则适用的安全校验档位（mirrors Swift `RuleSafetyProfile`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleSafetyProfile {
    #[default]
    Standard,
    EphemeralWorkspace,
    RepoWorktree,
    SkillMount,
    SkillCopy,
    DevCache,
}

/// Stable directory identity for TOCTOU worktree registration verification.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WorktreeDirectoryIdentity {
    pub volume_id: u64,
    pub file_id: u64,
    pub file_id_high: u64,
    pub created_timestamp: Option<FileTimestamp>,
}

impl WorktreeDirectoryIdentity {
    pub fn from_identity(identity: &crate::platform::FileIdentity) -> Option<Self> {
        if identity.file_id == 0 && identity.file_id_high == 0 {
            return None;
        }
        Some(Self {
            volume_id: identity.volume_id,
            file_id: identity.file_id,
            file_id_high: identity.file_id_high,
            created_timestamp: identity.created_timestamp,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeRegistrationIdentity {
    pub common_directory: WorktreeDirectoryIdentity,
    pub worktrees_directory: WorktreeDirectoryIdentity,
    pub git_directory: WorktreeDirectoryIdentity,
    pub checkout_parent: WorktreeDirectoryIdentity,
    pub common_pointer: crate::platform::FileIdentity,
    pub backlink: crate::platform::FileIdentity,
}

/// 单个 linked Git worktree 的只读状态快照（1:1 port of Swift `GitWorktreeInfo`）。
#[derive(Debug, Clone)]
pub struct GitWorktreeInfo {
    /// worktree 工作目录（包含 `.git` 指针文件）
    pub worktree_path: PathBuf,
    /// 主仓库内该 worktree 的管理目录（`<commonGitDir>/worktrees/<name>`）
    pub git_dir_path: PathBuf,
    /// 主仓库或裸仓的公共 Git 目录（`<repo>/.git` 或 `<bare>.git`）
    pub common_git_dir_path: PathBuf,
    /// 是否被 `git worktree lock` 锁定（`<gitDirURL>/locked` 存在）
    pub is_locked: bool,
    /// 是否存在未提交修改或未跟踪文件；当本机未安装 git 或检测超时/失败时为 `None`
    pub has_uncommitted_changes: Option<bool>,
    /// `HEAD` 上不在其他本地分支或远端跟踪分支中的提交，无法确认时为 `None`
    pub has_unmerged_commits: Option<bool>,
    pub registration_identity: Option<WorktreeRegistrationIdentity>,
}

impl PartialEq for GitWorktreeInfo {
    fn eq(&self, other: &Self) -> bool {
        self.worktree_path == other.worktree_path
            && self.git_dir_path == other.git_dir_path
            && self.common_git_dir_path == other.common_git_dir_path
            && self.is_locked == other.is_locked
            && self.has_uncommitted_changes == other.has_uncommitted_changes
            && self.has_unmerged_commits == other.has_unmerged_commits
    }
}

impl Eq for GitWorktreeInfo {}

impl GitWorktreeInfo {
    /// 提炼关联主仓库名称（去掉 `.git` 后缀），用于展示项目归属。
    pub fn repository_name(&self) -> Option<String> {
        let normalized = PlatformPath::normalize_path(&self.common_git_dir_path);
        let last = PlatformPath::last_path_component(&normalized);
        if last == ".git" {
            let parent = PlatformPath::parent(&normalized)?;
            let parent_name = PlatformPath::last_path_component(&parent);
            return if parent_name.is_empty() || parent_name == "/" {
                None
            } else {
                Some(parent_name)
            };
        }
        if let Some(start) = last.len().checked_sub(4) {
            if last.is_char_boundary(start) && last[start..].eq_ignore_ascii_case(".git") {
                let stripped = &last[..start];
                return if stripped.is_empty() {
                    None
                } else {
                    Some(stripped.to_string())
                };
            }
        }
        if last.is_empty() {
            None
        } else {
            Some(last)
        }
    }
}

/// 关联项目证据（mirrors Swift `SessionProjectEvidence`）
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SessionProjectEvidence {
    Reported(String),
    ExactIndex(String),
    Conflict,
}

impl SessionProjectEvidence {
    pub fn path(&self) -> Option<&str> {
        match self {
            Self::Reported(p) | Self::ExactIndex(p) => Some(p.as_str()),
            Self::Conflict => None,
        }
    }

    pub fn merging(first: Option<&Self>, second: Option<&Self>) -> Option<Self> {
        match (first, second) {
            (None, None) => None,
            (Some(a), None) => Some(a.clone()),
            (None, Some(b)) => Some(b.clone()),
            (Some(a), Some(b)) => {
                if a.path().is_some() && a.path() == b.path() {
                    Some(a.clone())
                } else {
                    Some(Self::Conflict)
                }
            }
        }
    }

    pub fn workspace_path(
        raw: Option<&str>,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Option<String> {
        PlatformPath::normalize_workspace_path(raw, platform)
    }
}

/// 活跃会话守卫判定的单条原因（mirrors Swift `SessionActivityReason`）
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivityReason {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<LocalizedMessage>,
}

/// 单次清理中活跃会话守卫的生效情况（mirrors Swift `SessionGuardSummary`）
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionGuardSummary {
    pub guarded_active_session_count: usize,
    pub overridden_active_session_count: usize,
    pub running_lock_blocked_count: usize,
    #[serde(default)]
    pub guarded_active_session_names: Vec<String>,
    #[serde(default)]
    pub overridden_active_session_names: Vec<String>,
}

impl SessionGuardSummary {
    pub fn is_empty(&self) -> bool {
        self.guarded_active_session_count == 0
            && self.overridden_active_session_count == 0
            && self.running_lock_blocked_count == 0
    }
}

/// Inventory source kind (mirrors Swift `InventorySourceKind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InventorySourceKind {
    SkillsRoot,
    McpConfig,
}

impl InventorySourceKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SkillsRoot => "skillsRoot",
            Self::McpConfig => "mcpConfig",
        }
    }
}

/// MCP config file format (mirrors Swift `MCPConfigFormat`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpConfigFormat {
    Json,
    Jsonc,
    Toml,
}

impl McpConfigFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Jsonc => "jsonc",
            Self::Toml => "toml",
        }
    }
}

/// Inventory source trust tier (mirrors Swift `InventoryTrustTier`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InventorySourceTrust {
    BuiltIn,
    OfficialRegistry,
    LocalUnverified,
}

impl InventorySourceTrust {
    pub const fn allows_cleanup(self) -> bool {
        match self {
            Self::BuiltIn | Self::OfficialRegistry => true,
            Self::LocalUnverified => false,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BuiltIn => "builtIn",
            Self::OfficialRegistry => "officialRegistry",
            Self::LocalUnverified => "localUnverified",
        }
    }
}

/// Validated inventory source (mirrors Swift `ResolvedInventorySource`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ResolvedInventorySource {
    pub source_id: String,
    pub client_id: String,
    pub kind: InventorySourceKind,
    pub path: PathBuf,
    pub format: Option<McpConfigFormat>,
    pub servers: Vec<String>,
    pub trust: InventorySourceTrust,
    pub allows_cleanup: bool,
}

/// 单条实际存在于本机的扫描条目（mirrors Swift `CleanableItem`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanableItem {
    pub id: String,
    pub client_id: String,
    pub client_name: String,
    pub rule_id: String,
    pub display_name: String,
    pub session_title: Option<String>,
    pub session_project_name: Option<String>,
    pub exact_session_id: Option<String>,
    pub project_evidence: Option<SessionProjectEvidence>,
    pub is_session_artifact: bool,
    pub cleanup_snapshot: Option<FileCleanupSnapshot>,
    pub file_name: String,
    pub path: PathBuf,
    pub category: ScanCategory,
    pub recommendation: CleanupRecommendation,
    pub safety_note: String,
    pub hard_protection_reason: Option<String>,
    pub display_name_message: Option<LocalizedMessage>,
    pub safety_note_message: Option<LocalizedMessage>,
    pub hard_protection_message: Option<LocalizedMessage>,
    pub requires_individual_selection: bool,
    pub source_badge: Option<String>,
    pub source_badge_key: Option<String>,
    pub is_recently_modified: bool,
    pub size_bytes: i64,
    pub file_count: usize,
    pub modified_at: FileTimestamp,
    pub is_directory: bool,
    pub safety_profile: RuleSafetyProfile,
    pub active_lock_file_names: Vec<String>,
    pub worktree_subpath: Option<String>,
    pub session_activity_guard_reasons: Option<Vec<SessionActivityReason>>,
    pub worktree_registration_snapshot: Option<FileCleanupSnapshot>,
    pub temp_lock_policy: Option<TempLockPolicy>,
}

impl CleanableItem {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        client_id: impl Into<String>,
        client_name: impl Into<String>,
        rule_id: impl Into<String>,
        display_name: impl Into<String>,
        file_name: impl Into<String>,
        path: PathBuf,
        category: ScanCategory,
        recommendation: Option<CleanupRecommendation>,
        safety_note: impl Into<String>,
        size_bytes: i64,
        file_count: usize,
        modified_at: FileTimestamp,
        is_directory: bool,
    ) -> Self {
        let client_id = client_id.into();
        let normalized_str = PlatformPath::normalize_path(&path);
        let standardized = PlatformPath::to_path_buf(&normalized_str);
        let id = format!("{client_id}::{normalized_str}");
        let resolved_rec = recommendation.unwrap_or_else(|| category.default_recommendation());
        Self {
            id,
            client_id,
            client_name: client_name.into(),
            rule_id: rule_id.into(),
            display_name: display_name.into(),
            session_title: None,
            session_project_name: None,
            exact_session_id: None,
            project_evidence: None,
            is_session_artifact: false,
            cleanup_snapshot: None,
            file_name: file_name.into(),
            path: standardized,
            category,
            recommendation: resolved_rec,
            safety_note: safety_note.into(),
            hard_protection_reason: None,
            display_name_message: None,
            safety_note_message: None,
            hard_protection_message: None,
            requires_individual_selection: false,
            source_badge: None,
            source_badge_key: None,
            is_recently_modified: false,
            size_bytes,
            file_count,
            modified_at,
            is_directory,
            safety_profile: RuleSafetyProfile::Standard,
            active_lock_file_names: Vec::new(),
            worktree_subpath: None,
            session_activity_guard_reasons: None,
            worktree_registration_snapshot: None,
            temp_lock_policy: None,
        }
    }

    pub fn with_hard_protection(
        mut self,
        reason: impl Into<String>,
        message: Option<LocalizedMessage>,
    ) -> Self {
        let reason = reason.into();
        self.recommendation = CleanupRecommendation::NotRecommended;
        self.safety_note = reason.clone();
        self.hard_protection_reason = Some(reason);
        if let Some(msg) = message {
            self.safety_note_message = Some(msg.clone());
            self.hard_protection_message = Some(msg);
        }
        self
    }

    pub fn is_cleanable(&self) -> bool {
        self.recommendation.is_cleanable()
    }

    pub fn is_guarded_active_session(&self) -> bool {
        self.session_activity_guard_reasons
            .as_ref()
            .is_some_and(|r| !r.is_empty())
    }

    pub fn is_bulk_selectable(&self) -> bool {
        self.is_cleanable() && !self.requires_individual_selection
    }

    fn is_untitled_session_placeholder(&self) -> bool {
        let name = self.display_name.trim();
        let file_stem = if self.is_directory {
            self.file_name.clone()
        } else {
            PlatformPath::deleting_path_extension(&self.file_name)
        };
        name.is_empty() || (name == self.file_name && is_uuid_string(&file_stem))
    }

    pub fn preferred_display_title(&self) -> String {
        if self.category != ScanCategory::Sessions {
            return self.display_name.clone();
        }
        if let Some(ref title) = self.session_title {
            if !title.trim().is_empty() {
                return title.clone();
            }
        }
        if self.is_untitled_session_placeholder() {
            "未命名会话".to_string()
        } else {
            self.display_name.trim().to_string()
        }
    }

    pub fn preferred_title_message(&self) -> Option<LocalizedMessage> {
        if self.category == ScanCategory::Sessions {
            if let Some(ref title) = self.session_title {
                if !title.trim().is_empty() {
                    return None;
                }
            }
            if self.is_untitled_session_placeholder() {
                return Some(LocalizedMessage::new("core.untitledSession"));
            }
        }
        self.display_name_message.clone()
    }

    pub fn applying_project_protection(&self) -> Self {
        let mut copy = self.clone();
        let reason = "此条目属于受保护的项目，或包含该项目的数据".to_string();
        let msg = LocalizedMessage::new("core.projectProtected");
        copy.recommendation = CleanupRecommendation::NotRecommended;
        copy.safety_note = reason.clone();
        copy.hard_protection_reason = Some(reason);
        copy.safety_note_message = Some(msg.clone());
        copy.hard_protection_message = Some(msg);
        copy
    }
}

fn is_uuid_string(s: &str) -> bool {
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

/// 成功移入废纸篓的条目记录（mirrors Swift `TrashedItemRecord`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrashedItemRecord {
    pub item: CleanableItem,
    pub resulting_trash_path: Option<PathBuf>,
    pub trashed_bytes: i64,
}

impl TrashedItemRecord {
    pub fn new(
        item: CleanableItem,
        resulting_trash_path: Option<PathBuf>,
        trashed_bytes: Option<i64>,
    ) -> Self {
        let bytes = trashed_bytes.unwrap_or(item.size_bytes).max(0);
        Self {
            item,
            resulting_trash_path,
            trashed_bytes: bytes,
        }
    }
}

/// 清理失败或被安全策略拦截的条目记录（mirrors Swift `CleanupFailure`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupFailure {
    pub item: CleanableItem,
    pub reason: String,
    pub reason_message: Option<LocalizedMessage>,
}

impl CleanupFailure {
    pub fn new(
        item: CleanableItem,
        reason: impl Into<String>,
        reason_message: Option<LocalizedMessage>,
    ) -> Self {
        Self {
            item,
            reason: reason.into(),
            reason_message,
        }
    }
}

/// 单次「移入废纸篓」操作的执行反馈（mirrors Swift `CleanupResult`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupResult {
    pub trashed_items: Vec<TrashedItemRecord>,
    pub skipped_protected_items: Vec<CleanupFailure>,
    pub failed_items: Vec<CleanupFailure>,
    pub freed_bytes: i64,
    pub completed_at: FileTimestamp,
    pub session_guard: SessionGuardSummary,
}

impl CleanupResult {
    pub fn trashed_count(&self) -> usize {
        self.trashed_items.len()
    }

    pub fn has_failures(&self) -> bool {
        !self.failed_items.is_empty() || !self.skipped_protected_items.is_empty()
    }
}
