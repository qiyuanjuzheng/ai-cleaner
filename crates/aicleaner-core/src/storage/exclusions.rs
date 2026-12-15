use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::models::{CleanableItem, ScanCategory};
use crate::platform::{FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformPath};
use crate::storage::io::{CoreStorageError, CoreStorageIO};
use crate::utilities::{generate_uuid_v4, iso8601_timestamp};

/// 单条被用户手动排除的条目记录（1:1 port of Swift `ExcludedItemRecord`）
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcludedItemRecord {
    pub id: String,
    pub normalized_path: String,
    pub display_name: String,
    #[serde(rename = "clientID")]
    pub client_id: String,
    pub client_name: String,
    pub category: ScanCategory,
    pub is_directory: bool,
    #[serde(with = "iso8601_timestamp")]
    pub excluded_at: FileTimestamp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_project: Option<bool>,
}

impl ExcludedItemRecord {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        path: &str,
        display_name: impl Into<String>,
        client_id: impl Into<String>,
        client_name: impl Into<String>,
        category: ScanCategory,
        is_directory: bool,
        excluded_at: FileTimestamp,
        session_project_name: Option<String>,
        is_project: Option<bool>,
    ) -> Self {
        Self {
            id: generate_uuid_v4(),
            normalized_path: ExcludedItemMatcher::normalize_path(path),
            display_name: display_name.into(),
            client_id: client_id.into(),
            client_name: client_name.into(),
            category,
            is_directory,
            excluded_at,
            session_project_name,
            is_project,
        }
    }

    pub fn from_item(item: &CleanableItem, excluded_at: FileTimestamp) -> Self {
        Self::new(
            &PlatformPath::file_system_path(&item.path),
            item.preferred_display_title(),
            item.client_id.clone(),
            item.client_name.clone(),
            item.category,
            item.is_directory,
            excluded_at,
            item.session_project_name.clone(),
            None,
        )
    }

    pub fn path(&self) -> PathBuf {
        PlatformPath::to_path_buf(&self.normalized_path)
    }
}

/// 基于规范化路径的排除条目匹配器（1:1 port of Swift `ExcludedItemMatcher`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExcludedItemMatcher {
    exact_paths: HashSet<String>,
    directory_prefixes: Vec<String>,
    ancestor_paths: HashSet<String>,
    case_insensitive: bool,
}

impl ExcludedItemMatcher {
    pub fn from_records(records: &[ExcludedItemRecord], case_insensitive: Option<bool>) -> Self {
        let paths: Vec<String> = records
            .iter()
            .filter(|r| r.is_project != Some(true))
            .map(|r| r.normalized_path.clone())
            .collect();
        Self::from_paths(&paths, case_insensitive)
    }

    pub fn from_paths<S: AsRef<str>>(paths: &[S], case_insensitive: Option<bool>) -> Self {
        let ci = case_insensitive.unwrap_or_else(Self::default_case_insensitive);
        let mut exact = HashSet::new();
        let mut prefixes = HashSet::new();
        let mut ancestors = HashSet::new();

        for raw in paths {
            for variant in Self::path_variants(raw.as_ref(), ci) {
                if !exact.insert(variant.clone()) {
                    continue;
                }
                PlatformPath::for_each_ancestor(&variant, |anc| {
                    ancestors.insert(anc.to_string());
                });
                if !PlatformPath::is_root(&variant) {
                    prefixes.insert(format!("{variant}/"));
                }
            }
        }

        Self {
            exact_paths: exact,
            directory_prefixes: prefixes.into_iter().collect(),
            ancestor_paths: ancestors,
            case_insensitive: ci,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.exact_paths.is_empty()
    }

    pub fn is_excluded_path(&self, path: &Path) -> bool {
        if self.exact_paths.is_empty() {
            return false;
        }
        self.is_excluded(&PlatformPath::file_system_path(path))
    }

    pub fn is_excluded(&self, path: &str) -> bool {
        self.matches(path, false)
    }

    pub fn blocks_cleanup(&self, path: &Path, is_directory: bool) -> bool {
        self.matches(&PlatformPath::file_system_path(path), is_directory)
    }

    fn matches(&self, path: &str, including_ancestors: bool) -> bool {
        if self.exact_paths.is_empty() {
            return false;
        }
        let normalized = Self::normalize_path(path);
        let direct_key = if self.case_insensitive {
            normalized.to_lowercase()
        } else {
            normalized.clone()
        };
        if self.matches_direct(&direct_key, including_ancestors) {
            return true;
        }

        let resolved = Self::canonical_match_path(&normalized);
        let resolved_key = if self.case_insensitive {
            resolved.to_lowercase()
        } else {
            resolved
        };
        resolved_key != direct_key && self.matches_direct(&resolved_key, including_ancestors)
    }

    fn matches_direct(&self, candidate: &str, including_ancestors: bool) -> bool {
        if self.exact_paths.contains(candidate)
            || (including_ancestors && self.ancestor_paths.contains(candidate))
        {
            return true;
        }
        self.directory_prefixes
            .iter()
            .any(|prefix| candidate.starts_with(prefix))
    }

    pub fn normalize_path(path: &str) -> String {
        PlatformPath::normalize(path)
    }

    pub fn canonical_match_path(path: &str) -> String {
        let normalized = PlatformPath::normalize(path);
        let resolved = PlatformPath::resolve_symlinks_fallback(&PlatformPath::to_path_buf(&normalized));
        PlatformPath::normalize_path(&resolved)
    }

    const fn default_case_insensitive() -> bool {
        #[cfg(target_os = "linux")]
        {
            false
        }
        #[cfg(not(target_os = "linux"))]
        {
            true
        }
    }

    fn path_variants(path: &str, case_insensitive: bool) -> Vec<String> {
        let normalized = Self::normalize_path(path);
        let resolved = Self::canonical_match_path(&normalized);
        let n_key = if case_insensitive {
            normalized.to_lowercase()
        } else {
            normalized
        };
        let r_key = if case_insensitive {
            resolved.to_lowercase()
        } else {
            resolved
        };
        if n_key == r_key {
            vec![n_key]
        } else {
            vec![n_key, r_key]
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum RecordKey {
    Path(String),
    Project {
        client_id: String,
        workspace_path: String,
    },
}

/// 持久化管理用户排除的清理条目清单（1:1 port of Swift `ExcludedItemStore`）
#[derive(Debug, Clone)]
pub struct ExcludedItemStore {
    storage_path: PathBuf,
    case_insensitive: bool,
}

impl ExcludedItemStore {
    pub fn new(storage_path: PathBuf, case_insensitive: Option<bool>) -> Self {
        Self {
            storage_path,
            case_insensitive: case_insensitive
                .unwrap_or_else(ExcludedItemMatcher::default_case_insensitive),
        }
    }

    pub fn for_platform(platform: &dyn PlatformAdapter) -> Self {
        Self {
            storage_path: platform.user_data_directory().join("excluded-items.json"),
            case_insensitive: platform.paths_are_case_insensitive(),
        }
    }

    pub fn default_host() -> Self {
        Self::for_platform(&HostPlatformAdapter::new())
    }

    pub fn storage_path(&self) -> &Path {
        &self.storage_path
    }

    pub fn load(&self) -> Vec<ExcludedItemRecord> {
        self.load_checked().unwrap_or_default()
    }

    pub fn load_checked(&self) -> Result<Vec<ExcludedItemRecord>, CoreStorageError> {
        let records =
            CoreStorageIO::read_json::<Vec<ExcludedItemRecord>>(&self.storage_path, true)?
                .unwrap_or_default();
        Ok(self.deduplicate_and_sort(records))
    }

    pub fn add(
        &self,
        record: ExcludedItemRecord,
    ) -> Result<Vec<ExcludedItemRecord>, CoreStorageError> {
        let mut existing = self.load_checked()?;
        let candidate_key = self.record_key(&record);
        if existing.iter().any(|r| self.record_key(r) == candidate_key) {
            return Ok(existing);
        }
        existing.push(record);
        let sorted = self.deduplicate_and_sort(existing);
        self.save(&sorted)?;
        Ok(sorted)
    }

    pub fn exclude(
        &self,
        item: &CleanableItem,
        at: FileTimestamp,
    ) -> Result<Vec<ExcludedItemRecord>, CoreStorageError> {
        self.add(ExcludedItemRecord::from_item(item, at))
    }

    pub fn remove_by_id(&self, id: &str) -> Result<Vec<ExcludedItemRecord>, CoreStorageError> {
        let mut existing = self.load_checked()?;
        let before = existing.len();
        existing.retain(|r| r.id != id);
        if existing.len() != before {
            self.save(&existing)?;
        }
        Ok(existing)
    }

    pub fn remove_by_path(&self, path: &str) -> Result<Vec<ExcludedItemRecord>, CoreStorageError> {
        let mut existing = self.load_checked()?;
        let target_key = RecordKey::Path(self.canonical_key(path));
        let before = existing.len();
        existing.retain(|r| self.record_key(r) != target_key);
        if existing.len() != before {
            self.save(&existing)?;
        }
        Ok(existing)
    }

    pub fn remove_all(&self) -> Result<Vec<ExcludedItemRecord>, CoreStorageError> {
        let _ = self.load_checked()?;
        self.save(&[])?;
        Ok(Vec::new())
    }

    pub fn save(&self, records: &[ExcludedItemRecord]) -> Result<(), CoreStorageError> {
        let sorted = self.deduplicate_and_sort(records.to_vec());
        CoreStorageIO::write_json(&sorted, &self.storage_path)
    }

    fn canonical_key(&self, path: &str) -> String {
        let canonical = ExcludedItemMatcher::canonical_match_path(path);
        if self.case_insensitive {
            canonical.to_lowercase()
        } else {
            canonical
        }
    }

    fn record_key(&self, record: &ExcludedItemRecord) -> RecordKey {
        if record.is_project == Some(true) {
            RecordKey::Project {
                client_id: record.client_id.clone(),
                workspace_path: self.canonical_key(&record.normalized_path),
            }
        } else {
            RecordKey::Path(self.canonical_key(&record.normalized_path))
        }
    }

    fn deduplicate_and_sort(&self, mut records: Vec<ExcludedItemRecord>) -> Vec<ExcludedItemRecord> {
        records.sort_by(|lhs, rhs| {
            rhs.excluded_at
                .cmp(&lhs.excluded_at)
                .then_with(|| lhs.normalized_path.cmp(&rhs.normalized_path))
        });
        let mut seen = HashSet::new();
        let mut unique = Vec::with_capacity(records.len());
        for record in records {
            if seen.insert(self.record_key(&record)) {
                unique.push(record);
            }
        }
        unique
    }
}
