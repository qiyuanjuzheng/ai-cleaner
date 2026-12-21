use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::models::{
    CleanableItem, CleanupRecommendation, CleanupResult, LocalizedMessage, ScanCategory,
    SessionGuardSummary, TrashedItemRecord,
};
use crate::platform::{FileIdentity, FileKind, FileTimestamp, PlatformPath};
use crate::uninstall::install_catalog::UninstallTier;
use crate::uninstall::runner::PackageUninstallStep;
use crate::uninstall::windows_registry::WindowsUninstallerStep;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UninstallError {
    UnknownClient(String),
}

impl fmt::Display for UninstallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownClient(id) => write!(f, "Unknown uninstall client: {id}"),
        }
    }
}

impl std::error::Error for UninstallError {}

/// 卸载计划条目的类型（1:1 port of Swift `UninstallEntryKind`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UninstallEntryKind {
    AppBundle,
    Binary,
    Package,
    Residue,
    Data,
}

impl UninstallEntryKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AppBundle => "appBundle",
            Self::Binary => "binary",
            Self::Package => "package",
            Self::Residue => "residue",
            Self::Data => "data",
        }
    }
}

/// 根节点身份（卷 + inode + 类型 + 大小 + 创建/变更锚点），用于发现预览到执行之间目标被替换。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FileIdentityToken {
    pub volume_id: u64,
    pub file_id: u64,
    pub file_id_high: u64,
    pub kind: FileKind,
    pub size: i64,
    pub creation_anchor: Option<FileTimestamp>,
}

impl FileIdentityToken {
    pub fn from_identity(identity: &FileIdentity) -> Self {
        Self {
            volume_id: identity.volume_id,
            file_id: identity.file_id,
            file_id_high: identity.file_id_high,
            kind: identity.kind,
            size: identity.size,
            creation_anchor: identity.created_timestamp.or(identity.changed_timestamp),
        }
    }
}

/// 卸载计划中的单个条目：文件系统目标、包管理器步骤或 Windows 官方卸载向导步骤。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UninstallEntry {
    pub id: String,
    pub kind: UninstallEntryKind,
    pub tier: UninstallTier,
    pub display_name: String,
    pub path: Option<PathBuf>,
    pub size_bytes: i64,
    pub file_count: usize,
    pub is_directory: bool,
    pub package_step: Option<PackageUninstallStep>,
    pub windows_uninstaller: Option<WindowsUninstallerStep>,
    pub identity_token: Option<FileIdentityToken>,
}

impl UninstallEntry {
    pub fn is_package(&self) -> bool {
        self.package_step.is_some()
    }

    pub fn is_native_uninstaller(&self) -> bool {
        self.windows_uninstaller.is_some()
    }

    pub fn is_external_command(&self) -> bool {
        self.package_step.is_some() || self.windows_uninstaller.is_some()
    }
}

/// 被安全策略或存在性检查排除、不会进入计划的条目。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UninstallSkippedEntry {
    pub display_name: String,
    pub path: String,
    pub reason: String,
    pub reason_message: Option<LocalizedMessage>,
}

/// 阻止卸载继续的原因。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum UninstallBlocker {
    Running { process: String },
    NothingToUninstall,
    ProtectionUnreadable,
}

impl UninstallBlocker {
    pub fn message(&self) -> String {
        match self {
            Self::Running { process } => {
                format!("客户端仍在运行（{process}），请先退出后再卸载")
            }
            Self::NothingToUninstall => "未发现可卸载的内容".to_string(),
            Self::ProtectionUnreadable => "无法读取项目保护设置，请检查设置后重试".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningCheck {
    pub app_paths: Vec<PathBuf>,
    pub process_names: Vec<String>,
    pub excluded_app_paths: Vec<PathBuf>,
}

/// 一次卸载预览的完整计划（1:1 port of Swift `UninstallPlan`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UninstallPlan {
    pub client_id: String,
    pub client_name: String,
    pub include_user_data: bool,
    pub include_credentials: bool,
    pub entries: Vec<UninstallEntry>,
    pub skipped: Vec<UninstallSkippedEntry>,
    pub blockers: Vec<UninstallBlocker>,
    pub warnings: Vec<String>,
    pub warning_messages: Vec<LocalizedMessage>,
    pub running_check: RunningCheck,
}

impl UninstallPlan {
    pub fn total_bytes(&self) -> i64 {
        self.entries.iter().map(|e| e.size_bytes).sum()
    }

    pub fn is_executable(&self) -> bool {
        self.blockers.is_empty() && !self.entries.is_empty()
    }

    pub fn entries_in(&self, tier: UninstallTier) -> Vec<&UninstallEntry> {
        self.entries.iter().filter(|e| e.tier == tier).collect()
    }

    pub fn bytes_in(&self, tier: UninstallTier) -> i64 {
        self.entries
            .iter()
            .filter(|e| e.tier == tier)
            .map(|e| e.size_bytes)
            .sum()
    }
}

/// 客户端安装状态（`clients.list` 使用；只做廉价的文件系统检查，不启动包管理器）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ClientInstallStatus {
    pub installed: bool,
    pub running: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UninstallFailure {
    pub entry: UninstallEntry,
    pub reason: String,
    pub reason_message: Option<LocalizedMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UninstallPackageOutcome {
    pub entry: UninstallEntry,
    pub command_line: String,
    pub success: bool,
    pub message: String,
    pub message_detail: Option<LocalizedMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TrashedUninstallRecord {
    pub entry: UninstallEntry,
    pub resulting_trash_path: Option<PathBuf>,
    pub trashed_bytes: i64,
}

impl TrashedUninstallRecord {
    pub fn cleanable_item(&self, client_id: &str, client_name: &str) -> CleanableItem {
        let path = self.entry.path.clone().unwrap_or_else(|| PathBuf::from("/"));
        let category = match self.entry.tier {
            UninstallTier::App => ScanCategory::Custom,
            UninstallTier::Residual => ScanCategory::Cache,
            UninstallTier::UserData => ScanCategory::Sessions,
            UninstallTier::Credentials => ScanCategory::ProtectedData,
        };
        let file_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(&path));
        CleanableItem::new(
            client_id,
            client_name,
            format!("uninstall-{}", self.entry.id),
            &self.entry.display_name,
            file_name,
            path,
            category,
            Some(CleanupRecommendation::ReviewSuggested),
            format!("卸载 {client_name} 时移入废纸篓"),
            self.entry.size_bytes,
            self.entry.file_count,
            FileTimestamp::now(),
            self.entry.is_directory,
        )
    }
}

/// 一次卸载执行的结果（1:1 port of Swift `UninstallResult`）。
#[derive(Debug, Clone)]
pub struct UninstallResult {
    pub client_id: String,
    pub client_name: String,
    pub trashed: Vec<TrashedUninstallRecord>,
    pub package_outcomes: Vec<UninstallPackageOutcome>,
    pub skipped: Vec<UninstallFailure>,
    pub failed: Vec<UninstallFailure>,
    pub freed_bytes: i64,
    pub completed_at: FileTimestamp,
}

impl UninstallResult {
    pub fn has_failures(&self) -> bool {
        !self.failed.is_empty()
            || !self.skipped.is_empty()
            || self.package_outcomes.iter().any(|p| !p.success)
    }

    pub fn changed_anything(&self) -> bool {
        !self.trashed.is_empty() || self.package_outcomes.iter().any(|p| p.success)
    }

    pub fn as_cleanup_result(&self) -> CleanupResult {
        let trashed_items: Vec<TrashedItemRecord> = self
            .trashed
            .iter()
            .map(|r| TrashedItemRecord {
                item: r.cleanable_item(&self.client_id, &self.client_name),
                resulting_trash_path: r.resulting_trash_path.clone(),
                trashed_bytes: r.trashed_bytes,
            })
            .collect();
        CleanupResult {
            trashed_items,
            skipped_protected_items: Vec::new(),
            failed_items: Vec::new(),
            freed_bytes: self.freed_bytes,
            completed_at: self.completed_at,
            session_guard: SessionGuardSummary::default(),
        }
    }
}
