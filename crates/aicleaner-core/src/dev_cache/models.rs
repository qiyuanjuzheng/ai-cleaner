use serde::{Deserialize, Serialize};

use crate::models::LocalizedMessage;
use crate::platform::FileTimestamp;
use crate::safety::FileCleanupSnapshot;
use crate::utilities::iso8601_timestamp;

/// Supported built-in developer cache tools and project build targets (1:1 port of Swift `DevCacheToolID`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevCacheToolID {
    Uv,
    Pnpm,
    Homebrew,
    Pip,
    Npm,
    Yarn,
    Bun,
    Cargo,
    CargoTarget,
}

impl DevCacheToolID {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Uv => "uv",
            Self::Pnpm => "pnpm",
            Self::Homebrew => "homebrew",
            Self::Pip => "pip",
            Self::Npm => "npm",
            Self::Yarn => "yarn",
            Self::Bun => "bun",
            Self::Cargo => "cargo",
            Self::CargoTarget => "cargoTarget",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevCacheEcosystem {
    Python,
    Javascript,
    Rust,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevCacheScope {
    GlobalCache,
    ProjectBuild,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevCacheActionKind {
    CliPrune,
    TrashDirectory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevCacheItemStatus {
    Ready,
    CliUnavailable,
    RunningBlocked,
    Empty,
    Protected,
}

/// Single scanned developer tool cache or project build artifact entry (1:1 port of Swift `DevCacheScanItem`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCacheScanItem {
    pub id: String,
    #[serde(rename = "toolID")]
    pub tool_id: DevCacheToolID,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_label_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub ecosystem: DevCacheEcosystem,
    pub scope: DevCacheScope,
    pub cache_path: String,
    pub size_bytes: i64,
    pub size_is_estimate: bool,
    pub action_kind: DevCacheActionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_preview: Option<String>,
    pub status: DevCacheItemStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_message: Option<LocalizedMessage>,
    /// Server-side TOCTOU snapshot held in memory only; excluded from JSON serialization.
    #[serde(skip)]
    pub file_snapshot: Option<FileCleanupSnapshot>,
}

/// Complete developer cache scan snapshot returned by `devCache.scan`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCacheSnapshot {
    #[serde(rename = "snapshotID")]
    pub snapshot_id: String,
    #[serde(with = "iso8601_timestamp")]
    pub scanned_at: FileTimestamp,
    pub items: Vec<DevCacheScanItem>,
    pub total_bytes: i64,
    pub ready_trash_bytes: i64,
    pub ready_prune_total_bytes: i64,
    pub configured_repo_root_count: usize,
}

/// Live-verified preview item returned by `devCache.preview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCachePreviewItem {
    pub id: String,
    #[serde(rename = "toolID")]
    pub tool_id: DevCacheToolID,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_label_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub ecosystem: DevCacheEcosystem,
    pub scope: DevCacheScope,
    pub cache_path: String,
    pub size_bytes: i64,
    pub size_is_estimate: bool,
    pub action_kind: DevCacheActionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_preview: Option<String>,
    pub blocked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_message: Option<LocalizedMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCachePreviewResult {
    #[serde(rename = "snapshotID")]
    pub snapshot_id: String,
    pub executable_items: Vec<DevCachePreviewItem>,
    pub blocked_items: Vec<DevCachePreviewItem>,
    pub trash_bytes: i64,
    pub prune_total_bytes: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DevCacheExecuteStatus {
    Succeeded,
    Blocked,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCacheExecuteItemResult {
    pub id: String,
    #[serde(rename = "toolID")]
    pub tool_id: DevCacheToolID,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_label_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    pub action_kind: DevCacheActionKind,
    pub status: DevCacheExecuteStatus,
    pub before_bytes: i64,
    pub after_bytes: i64,
    pub freed_bytes: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_output_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_detail: Option<LocalizedMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevCacheExecuteResult {
    #[serde(rename = "snapshotID")]
    pub snapshot_id: String,
    pub results: Vec<DevCacheExecuteItemResult>,
    pub total_freed_bytes: i64,
    pub succeeded_count: usize,
    pub blocked_count: usize,
    pub failed_count: usize,
    pub snapshot: DevCacheSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_error: Option<String>,
}
