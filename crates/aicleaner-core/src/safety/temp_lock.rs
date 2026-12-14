use std::collections::BTreeSet;
use std::path::Path;

use crate::platform::{FileIdentity, FileKind, FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath};
use crate::rules::BuiltInCatalog;

const RUNTIME_MARKERS: &[&str] = &["singletonlock", "singletonsocket"];
const LOCK_FILE_NAMES: &[&str] = &["lock", ".lock", "lockfile", ".lockfile"];
const LOCK_SUFFIXES: &[&str] = &[".lock", ".lck", ".pid"];

/// Occupancy checks shared by the system temp scanner and the pre-trash safety walk.
/// 1:1 port of Swift `TempLockPolicy`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TempLockPolicy {
    pub cooldown_hours: i64,
    presence_markers: BTreeSet<String>,
}

impl TempLockPolicy {
    pub fn new(platform: PlatformKind, cooldown_hours: i64, client_markers: &[&str]) -> Self {
        let mut markers: BTreeSet<String> = RUNTIME_MARKERS.iter().map(|s| (*s).to_string()).collect();
        for m in BuiltInCatalog::shared_temp_lock_markers(platform) {
            markers.insert(m);
        }
        for m in client_markers {
            markers.insert(m.to_lowercase());
        }
        Self {
            cooldown_hours,
            presence_markers: markers,
        }
    }

    pub fn is_active(
        &self,
        path: &Path,
        identity: &FileIdentity,
        cutoff: FileTimestamp,
        platform: &dyn PlatformAdapter,
    ) -> bool {
        let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(path)).to_lowercase();
        if self.presence_markers.contains(&name) {
            return true;
        }
        let is_lock_name = LOCK_FILE_NAMES.contains(&name.as_str())
            || name.starts_with(".lock")
            || LOCK_SUFFIXES.iter().any(|suffix| name.ends_with(suffix));
        if !is_lock_name {
            return false;
        }
        if identity.modified_timestamp > cutoff {
            return true;
        }
        identity.kind == FileKind::Regular && platform.has_active_file_lock(path)
    }
}
