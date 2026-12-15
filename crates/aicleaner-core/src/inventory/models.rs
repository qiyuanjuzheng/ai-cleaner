use serde::{Deserialize, Serialize};

pub use crate::models::{
    InventorySourceKind, InventorySourceTrust as InventoryTrustTier, McpConfigFormat,
    ResolvedInventorySource,
};
use crate::models::LocalizedMessage;
use crate::platform::{FileTimestamp, PlatformPath};

/// Read status reported for a resolved inventory source during scanning.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InventorySourceStatus {
    Ok,
    Empty,
    Unreadable,
    ParseError,
}

impl InventorySourceStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Empty => "empty",
            Self::Unreadable => "unreadable",
            Self::ParseError => "parseError",
        }
    }
}

/// An inventory source rejected by one of the three validation gates.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RejectedInventorySource {
    pub client_id: String,
    pub kind: InventorySourceKind,
    pub raw_path: String,
    pub reason: String,
    pub reason_message: LocalizedMessage,
}

/// Serialized source summary included in `InventorySnapshot` alongside its scan status.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InventorySourceSummary {
    pub source_id: String,
    pub client_id: String,
    pub kind: InventorySourceKind,
    pub path: String,
    pub format: Option<McpConfigFormat>,
    pub trust: InventoryTrustTier,
    pub allows_cleanup: bool,
    pub status: InventorySourceStatus,
}

impl InventorySourceSummary {
    pub fn from_source(source: &ResolvedInventorySource, status: InventorySourceStatus) -> Self {
        Self {
            source_id: source.source_id.clone(),
            client_id: source.client_id.clone(),
            kind: source.kind,
            path: PlatformPath::normalize_path(&source.path),
            format: source.format,
            trust: source.trust,
            allows_cleanup: source.allows_cleanup,
            status,
        }
    }
}

/// Stable on-disk identity key `(volumeID, fileID, fileIDHigh)` for a real skill directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SkillEntityKey {
    pub volume_id: u64,
    pub file_id: u64,
    pub file_id_high: u64,
}

/// A symlink or junction mount in a skills root that resolves in one hop to an existing `SkillEntity`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SkillMount {
    pub entry_id: String,
    pub source_id: String,
    pub client_id: String,
    pub name: String,
    pub path: String,
    pub target_path: String,
    pub trust: InventoryTrustTier,
    pub allows_cleanup: bool,
    pub removable: bool,
}

/// Classification of a symlink/junction entry that does not resolve in one hop to a live skill directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UnlinkedMountKind {
    Dangling,
    Unresolved,
}

impl UnlinkedMountKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dangling => "dangling",
            Self::Unresolved => "unresolved",
        }
    }
}

/// A dangling or unresolvable symlink/junction mount under a declared skills root.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UnlinkedSkillMount {
    pub entry_id: String,
    pub source_id: String,
    pub client_id: String,
    pub name: String,
    pub path: String,
    pub target_path: Option<String>,
    pub kind: UnlinkedMountKind,
    pub trust: InventoryTrustTier,
    pub allows_cleanup: bool,
    pub removable: bool,
}

/// A real skill directory discovered directly under a validated skills root.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SkillEntity {
    pub entry_id: String,
    pub source_id: String,
    pub client_id: String,
    pub entity_key: SkillEntityKey,
    pub name: String,
    pub description: Option<String>,
    pub version: Option<String>,
    pub path: String,
    pub size_bytes: i64,
    pub reclaimable_bytes: i64,
    pub shared_bytes: i64,
    pub file_count: usize,
    pub modified_at: FileTimestamp,
    pub content_hash: String,
    pub trust: InventoryTrustTier,
    pub allows_cleanup: bool,
    pub managed_by_lock: bool,
    pub mounts: Vec<SkillMount>,
    pub dependent_mount_count: usize,
    pub deps_missing: Vec<String>,
    pub deps_unknown: Vec<String>,
    pub removable: bool,
}

/// Deduplication classification of a group of related skill entities/mounts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillDedupeGroupKind {
    SharedMounts,
    DuplicateCopies,
    NameCollision,
    Standalone,
}

impl SkillDedupeGroupKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SharedMounts => "sharedMounts",
            Self::DuplicateCopies => "duplicateCopies",
            Self::NameCollision => "nameCollision",
            Self::Standalone => "standalone",
        }
    }
}

/// Strategy for selecting which duplicate skill entity to keep before applying dependency protection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillKeepRule {
    KeepAgents,
    KeepLatest,
    KeepOldest,
}

/// A planned deduplication group summarizing entities, kept selection, and removable candidates.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SkillDedupeGroup {
    pub group_id: String,
    pub name: String,
    pub kind: SkillDedupeGroupKind,
    pub entity_ids: Vec<String>,
    pub kept_entity_id: Option<String>,
    pub removable_entity_ids: Vec<String>,
    pub switched_for_dependents: bool,
    pub reclaimable_bytes: i64,
}

/// MCP server transport type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpTransport {
    Stdio,
    Http,
    Sse,
    Unknown,
}

impl McpTransport {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
            Self::Sse => "sse",
            Self::Unknown => "unknown",
        }
    }
}

/// MCP server read-only health evaluation status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpHealthStatus {
    Ok,
    Warn,
    Broken,
    Unknown,
}

impl McpHealthStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Warn => "warn",
            Self::Broken => "broken",
            Self::Unknown => "unknown",
        }
    }
}

/// A parsed and redacted MCP server entry.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct McpServerEntry {
    pub entry_id: String,
    pub source_id: String,
    pub client_id: String,
    pub name: String,
    pub transport: McpTransport,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub env_keys: Vec<String>,
    pub header_keys: Vec<String>,
    pub scope: String,
    pub project_path: Option<String>,
    pub config_path: String,
    pub status: McpHealthStatus,
    pub status_reason: Option<String>,
    pub status_reason_message: Option<LocalizedMessage>,
    pub command_outside_path: bool,
}

/// Complete read-only inventory snapshot returned by `SkillDedupePlanner` and served via `inventory.list`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InventorySnapshot {
    pub revision: usize,
    pub generated_at: FileTimestamp,
    pub sources: Vec<InventorySourceSummary>,
    pub rejected_sources: Vec<RejectedInventorySource>,
    pub skill_entities: Vec<SkillEntity>,
    pub unlinked_mounts: Vec<UnlinkedSkillMount>,
    pub skill_groups: Vec<SkillDedupeGroup>,
    pub mcp_servers: Vec<McpServerEntry>,
}

/// Kind of planned inventory removal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlannedRemovalKind {
    DuplicateCopy,
    DanglingMount,
}

impl PlannedRemovalKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DuplicateCopy => "duplicateCopy",
            Self::DanglingMount => "danglingMount",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PlannedRemoval {
    pub entry_id: String,
    pub group_id: String,
    pub path: String,
    pub kind: PlannedRemovalKind,
    pub bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SkippedRemoval {
    pub entry_id: String,
    pub path: String,
    pub reason: String,
    pub reason_message: LocalizedMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PlanGroup {
    pub group_id: String,
    pub name: String,
    pub kept_entry_id: String,
    pub kept_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InventoryCleanupPlan {
    pub revision: usize,
    pub groups: Vec<PlanGroup>,
    pub removals: Vec<PlannedRemoval>,
    pub skipped: Vec<SkippedRemoval>,
    pub total_bytes: i64,
}
