use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use crate::platform::{PlatformAdapter, PlatformPath};
use crate::storage::io::{CoreStorageError, CoreStorageIO};

/// 持久化受保护项目集合与项目空间映射（严格 fail-closed，1:1 port of Swift `ProjectProtectionStore`）。
#[derive(Debug, Clone)]
pub struct ProjectProtectionStore {
    storage_path: PathBuf,
}

impl ProjectProtectionStore {
    pub fn new(storage_path: PathBuf) -> Self {
        Self { storage_path }
    }

    pub fn for_platform(platform: &dyn PlatformAdapter) -> Self {
        Self {
            storage_path: platform.user_data_directory().join("protected-projects.json"),
        }
    }

    pub fn storage_path(&self) -> &Path {
        &self.storage_path
    }

    pub fn project_spaces_path(&self) -> PathBuf {
        let mut p = self.storage_path.clone();
        p.set_extension("spaces.json");
        p
    }

    /// 严格失败关闭（fail-closed）：文件不存在时返回空集合；若文件存在但无法解析则抛错（且不隔离移动原文件）。
    pub fn load(&self) -> Result<BTreeSet<String>, CoreStorageError> {
        let list =
            CoreStorageIO::read_json::<Vec<String>>(&self.storage_path, false)?.unwrap_or_default();
        Ok(list.into_iter().collect())
    }

    pub fn save(&self, projects: &BTreeSet<String>) -> Result<(), CoreStorageError> {
        let sorted: Vec<&String> = projects.iter().collect();
        CoreStorageIO::write_json_compact(&sorted, &self.storage_path)
    }

    pub fn load_project_spaces(
        &self,
    ) -> Result<BTreeMap<String, BTreeSet<String>>, CoreStorageError> {
        let spaces_path = self.project_spaces_path();
        let records = CoreStorageIO::read_json::<BTreeMap<String, Vec<String>>>(&spaces_path, false)?
            .unwrap_or_default();
        let mut result = BTreeMap::new();
        for (key, paths) in records {
            if paths.is_empty()
                || !paths
                    .iter()
                    .all(|p| PlatformPath::is_absolute(p) && !p.contains('\0'))
            {
                return Err(CoreStorageError::CorruptFile {
                    path: PlatformPath::file_system_path(&spaces_path),
                    backup_path: None,
                });
            }
            result.insert(key, paths.into_iter().collect());
        }
        Ok(result)
    }

    pub fn save_project_spaces(
        &self,
        projects: &BTreeMap<String, BTreeSet<String>>,
    ) -> Result<(), CoreStorageError> {
        let sorted: BTreeMap<&String, Vec<&String>> = projects
            .iter()
            .map(|(k, v)| (k, v.iter().collect()))
            .collect();
        CoreStorageIO::write_json_compact(&sorted, &self.project_spaces_path())
    }

    pub fn load_uninstall_protected_paths(&self) -> Result<BTreeSet<String>, CoreStorageError> {
        let mut all = self.load()?;
        for paths in self.load_project_spaces()?.into_values() {
            all.extend(paths);
        }
        Ok(all)
    }
}
