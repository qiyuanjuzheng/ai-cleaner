use std::fmt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::models::{LocalizedMessage, LocalizedParam};
use crate::platform::{FileKind, FileTimestamp, PlatformPath};
use crate::safety::{SafetyDecision, SafetyGuard};
use crate::storage::io::{CoreStorageError, CoreStorageIO};
use crate::utilities::{generate_uuid_v4, iso8601_timestamp};

/// 用户显式配置的只读代码扫描根目录（1:1 port of Swift `RepoRoot`）
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRoot {
    pub id: String,
    pub display_name: String,
    pub path: String,
    #[serde(with = "iso8601_timestamp")]
    pub added_at: FileTimestamp,
}

impl RepoRoot {
    pub fn new(display_name: impl Into<String>, path: &str, added_at: FileTimestamp) -> Self {
        Self {
            id: generate_uuid_v4(),
            display_name: display_name.into(),
            path: PlatformPath::normalize(path),
            added_at,
        }
    }

    pub fn path_buf(&self) -> PathBuf {
        PlatformPath::to_path_buf(&self.path)
    }
}

/// 代码扫描根目录管理错误（1:1 port of Swift `RepoRootError`）
#[derive(Debug)]
pub enum RepoRootError {
    DirectoryNotFound(String),
    NotADirectory(String),
    ProtectedPath {
        reason: String,
        localized: Option<LocalizedMessage>,
    },
    DuplicatePath(String),
    Storage(CoreStorageError),
}

impl RepoRootError {
    pub fn localized_message(&self) -> Option<LocalizedMessage> {
        match self {
            Self::DirectoryNotFound(path) => Some(LocalizedMessage::with_param(
                "core.customDir.notFound",
                "path",
                LocalizedParam::String(path.clone()),
            )),
            Self::NotADirectory(path) => Some(LocalizedMessage::with_param(
                "core.customDir.notDirectory",
                "path",
                LocalizedParam::String(path.clone()),
            )),
            Self::ProtectedPath { reason, localized } => {
                let param = match localized {
                    Some(msg) => LocalizedParam::Message(Box::new(msg.clone())),
                    None => LocalizedParam::String(reason.clone()),
                };
                Some(LocalizedMessage::with_param(
                    "core.customDir.protected",
                    "reason",
                    param,
                ))
            }
            Self::DuplicatePath(path) => Some(LocalizedMessage::with_param(
                "core.repoRoot.duplicate",
                "path",
                LocalizedParam::String(path.clone()),
            )),
            Self::Storage(_) => None,
        }
    }
}

impl fmt::Display for RepoRootError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DirectoryNotFound(path) => write!(f, "目录不存在：{path}"),
            Self::NotADirectory(path) => write!(f, "所选路径不是文件夹：{path}"),
            Self::ProtectedPath { reason, .. } => {
                write!(f, "出于安全限制，无法添加该目录：{reason}")
            }
            Self::DuplicatePath(path) => write!(f, "该目录已在代码目录列表中：{path}"),
            Self::Storage(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for RepoRootError {}

impl From<CoreStorageError> for RepoRootError {
    fn from(value: CoreStorageError) -> Self {
        Self::Storage(value)
    }
}

/// 持久化管理用户显式添加的代码扫描根目录（独立存储于 `repo-roots.json`，1:1 port of Swift `RepoRootStore`）。
#[derive(Clone)]
pub struct RepoRootStore {
    storage_path: PathBuf,
    safety_guard: SafetyGuard,
}

impl RepoRootStore {
    pub fn new(storage_path: PathBuf, safety_guard: SafetyGuard) -> Self {
        Self {
            storage_path,
            safety_guard,
        }
    }

    pub fn for_guard(safety_guard: SafetyGuard) -> Self {
        let storage_path = safety_guard
            .platform()
            .user_data_directory()
            .join("repo-roots.json");
        Self {
            storage_path,
            safety_guard,
        }
    }

    pub fn storage_path(&self) -> &Path {
        &self.storage_path
    }

    pub fn safety_guard(&self) -> &SafetyGuard {
        &self.safety_guard
    }

    pub fn load(&self) -> Vec<RepoRoot> {
        self.load_checked().unwrap_or_default()
    }

    pub fn load_checked(&self) -> Result<Vec<RepoRoot>, CoreStorageError> {
        Ok(CoreStorageIO::read_json::<Vec<RepoRoot>>(&self.storage_path, true)?.unwrap_or_default())
    }

    /// 校验路径是否可作为只读代码扫描根目录。
    pub fn validate(&self, path: &Path) -> SafetyDecision {
        let platform = self.safety_guard.platform();
        let normalized_path = PlatformPath::normalize_path(path);
        let standardized = PlatformPath::to_path_buf(&normalized_path);

        let Ok(identity) = platform.identity(&standardized) else {
            return SafetyDecision::blocked_param(
                format!("目录不存在：{normalized_path}"),
                "core.customDir.notFound",
                "path",
                LocalizedParam::String(normalized_path),
            );
        };
        if identity.kind.is_link_or_reparse_point() {
            let key = match identity.kind {
                FileKind::ReparsePoint { .. } => "safety.reparseOutside",
                _ => "safety.symlinkOutside",
            };
            return SafetyDecision::blocked_key("跳过符号链接或目录联接", key);
        }
        if identity.kind != FileKind::Directory {
            return SafetyDecision::blocked_param(
                format!("所选路径不是文件夹：{normalized_path}"),
                "core.customDir.notDirectory",
                "path",
                LocalizedParam::String(normalized_path),
            );
        }
        let safety = self.safety_guard.validate_repo_scan_root(&standardized);
        if !safety.is_allowed() {
            return safety;
        }

        let existing = self.load();
        if self.is_duplicate(&standardized, &existing) {
            return SafetyDecision::blocked_param(
                format!("该目录已在代码目录列表中：{normalized_path}"),
                "core.repoRoot.duplicate",
                "path",
                LocalizedParam::String(normalized_path),
            );
        }
        SafetyDecision::Allowed
    }

    pub fn add(
        &self,
        path: &Path,
        display_name: Option<&str>,
    ) -> Result<RepoRoot, RepoRootError> {
        let platform = self.safety_guard.platform();
        let normalized_path = PlatformPath::normalize_path(path);
        let standardized = PlatformPath::to_path_buf(&normalized_path);

        let Ok(identity) = platform.identity(&standardized) else {
            return Err(RepoRootError::DirectoryNotFound(normalized_path));
        };
        if identity.kind.is_link_or_reparse_point() {
            let key = match identity.kind {
                FileKind::ReparsePoint { .. } => "safety.reparseOutside",
                _ => "safety.symlinkOutside",
            };
            return Err(RepoRootError::ProtectedPath {
                reason: "跳过符号链接或目录联接".to_string(),
                localized: Some(LocalizedMessage::new(key)),
            });
        }
        if identity.kind != FileKind::Directory {
            return Err(RepoRootError::NotADirectory(normalized_path));
        }

        let decision = self.safety_guard.validate_repo_scan_root(&standardized);
        if let Some(reason) = decision.block_reason() {
            return Err(RepoRootError::ProtectedPath {
                reason: reason.to_string(),
                localized: decision.localized_reason().cloned(),
            });
        }

        let mut existing = self.load_checked()?;
        if self.is_duplicate(&standardized, &existing) {
            return Err(RepoRootError::DuplicatePath(normalized_path));
        }

        let trimmed = display_name.map(str::trim).unwrap_or("");
        let resolved_name = if trimmed.is_empty() {
            PlatformPath::last_path_component(&normalized_path)
        } else {
            trimmed.to_string()
        };
        let entry = RepoRoot::new(resolved_name, &normalized_path, FileTimestamp::now());
        existing.push(entry.clone());
        self.save(&existing)?;
        Ok(entry)
    }

    pub fn remove(&self, id: &str) -> Result<Vec<RepoRoot>, CoreStorageError> {
        let mut existing = self.load_checked()?;
        existing.retain(|r| r.id != id);
        self.save(&existing)?;
        Ok(existing)
    }

    pub fn save(&self, roots: &[RepoRoot]) -> Result<(), CoreStorageError> {
        CoreStorageIO::write_json(&roots, &self.storage_path)
    }

    fn is_duplicate(&self, candidate: &Path, existing: &[RepoRoot]) -> bool {
        let platform = self.safety_guard.platform();
        let candidate_resolved = platform.resolve_symlinks(candidate);
        let candidate_key = PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&candidate_resolved),
            platform.paths_are_case_insensitive(),
        );
        existing.iter().any(|entry| {
            let entry_resolved = platform.resolve_symlinks(&entry.path_buf());
            let entry_key = PlatformPath::comparison_key(
                &PlatformPath::normalize_path(&entry_resolved),
                platform.paths_are_case_insensitive(),
            );
            entry_key == candidate_key
        })
    }
}
