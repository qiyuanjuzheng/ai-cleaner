use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;

use aicleaner_core::models::{LocalizedMessage, SessionActivityReason};
use aicleaner_core::platform::{FileKind, FileTimestamp, PlatformAdapter, PlatformPath};
use aicleaner_core::scan::{
    session_activity_reason_key, MarkerRecencyActivityDetector, SessionActivityGuard,
    SessionActivityVerdict,
};

const WORKSPACE_ROOT_PREFIX: &str = "multica_workspaces";
const REGISTRY_DIRECTORY_NAME: &str = ".task_roots";
const REGISTRY_ENTRY_FILE_NAME: &str = "root.json";
const MAX_REGISTRY_ENTRY_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
struct RegistryEntry {
    relative_path: String,
}

struct RegistryCacheEntry {
    built_at: Instant,
    paths: HashSet<String>,
}

/// 1:1 port of `clients/multica/MulticaSessionActivityGuard.swift`.
pub struct MulticaSessionActivityGuard {
    managed_marker_names: Vec<String>,
    registry_completion_marker_name: String,
    registry_cache_ttl: Duration,
    platform: Arc<dyn PlatformAdapter>,
    home_directory: PathBuf,
    marker_recency_detector: MarkerRecencyActivityDetector,
    registry_cache: Mutex<Option<RegistryCacheEntry>>,
}

impl MulticaSessionActivityGuard {
    pub const CLIENT_ID: &'static str = "multica";

    pub fn new(platform: Arc<dyn PlatformAdapter>) -> Self {
        let home_directory = platform.home_directory();
        let markers = vec![".task_lock".to_string(), ".managed_env.json".to_string()];
        let marker_set: HashSet<String> = markers.iter().cloned().collect();
        let detector = MarkerRecencyActivityDetector::new(Arc::clone(&platform), marker_set, 24);
        Self {
            managed_marker_names: markers,
            registry_completion_marker_name: ".gc_meta.json".to_string(),
            registry_cache_ttl: Duration::from_secs(5),
            platform,
            home_directory,
            marker_recency_detector: detector,
            registry_cache: Mutex::new(None),
        }
    }

    fn is_managed_session_directory(&self, dir: &Path) -> bool {
        for marker in &self.managed_marker_names {
            let marker_path = dir.join(marker);
            if let Ok(identity) = self.platform.identity(&marker_path) {
                if matches!(identity.kind, FileKind::Regular | FileKind::Directory) {
                    return true;
                }
            }
        }
        false
    }

    fn registry_active_reason(&self, session_dir: &Path) -> Option<SessionActivityReason> {
        let registered = self.load_registered_task_directory_paths();
        let key = normalized_path_key(session_dir, self.platform.paths_are_case_insensitive());
        if !registered.contains(&key) {
            return None;
        }
        let completion_marker = session_dir.join(&self.registry_completion_marker_name);
        if self.platform.identity(&completion_marker).is_ok() {
            return None;
        }
        Some(SessionActivityReason {
            key: session_activity_reason_key::OWNERSHIP_REGISTRY_ACTIVE.to_string(),
            detail: Some(PlatformPath::normalize_path(session_dir)),
            message: Some(LocalizedMessage::new(
                "core.sessionGuard.ownershipRegistryActive",
            )),
        })
    }

    fn load_registered_task_directory_paths(&self) -> HashSet<String> {
        let now = Instant::now();
        if let Ok(guard) = self.registry_cache.lock() {
            if let Some(ref cached) = *guard {
                if now.saturating_duration_since(cached.built_at) < self.registry_cache_ttl {
                    return cached.paths.clone();
                }
            }
        }

        let case_insensitive = self.platform.paths_are_case_insensitive();
        let mut paths = HashSet::new();
        let home_children = self
            .platform
            .contents_of_directory(&self.home_directory)
            .unwrap_or_default();

        for child in home_children {
            let name = child
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            if !name.starts_with(WORKSPACE_ROOT_PREFIX) {
                continue;
            }
            let registry_root = child.join(REGISTRY_DIRECTORY_NAME);
            if !matches!(
                self.platform.identity(&registry_root),
                Ok(id) if id.kind == FileKind::Directory
            ) {
                continue;
            }
            let Ok(entries) = self.platform.contents_of_directory(&registry_root) else {
                continue;
            };
            let normalized_workspace_root = normalized_path_key(&child, case_insensitive);
            for entry_dir in entries {
                if !matches!(
                    self.platform.identity(&entry_dir),
                    Ok(id) if id.kind == FileKind::Directory
                ) {
                    continue;
                }
                let entry_file = entry_dir.join(REGISTRY_ENTRY_FILE_NAME);
                let Some(data) = self.read_bounded_regular_file(&entry_file, MAX_REGISTRY_ENTRY_BYTES)
                else {
                    continue;
                };
                let Ok(entry) = serde_json::from_slice::<RegistryEntry>(&data) else {
                    continue;
                };
                if let Some(task_dir) = validated_descendant_path(
                    &entry.relative_path,
                    &child,
                    &normalized_workspace_root,
                    case_insensitive,
                ) {
                    paths.insert(normalized_path_key(&task_dir, case_insensitive));
                }
            }
        }

        if let Ok(mut guard) = self.registry_cache.lock() {
            *guard = Some(RegistryCacheEntry {
                built_at: now,
                paths: paths.clone(),
            });
        }
        paths
    }

    fn read_bounded_regular_file(&self, path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
        if !matches!(
            self.platform.identity(path),
            Ok(id) if id.kind == FileKind::Regular
        ) {
            return None;
        }
        let mut reader = self.platform.open_read_only_regular_file(path)?;
        let data = reader.read_up_to(max_bytes + 1)?;
        if data.len() > max_bytes {
            return None;
        }
        Some(data)
    }
}

impl SessionActivityGuard for MulticaSessionActivityGuard {
    fn evaluate_activity(
        &self,
        session_directory: &Path,
        modified_at: Option<FileTimestamp>,
        reference_now: FileTimestamp,
    ) -> SessionActivityVerdict {
        if !self.is_managed_session_directory(session_directory) {
            return SessionActivityVerdict::inactive();
        }
        let mut reasons = self
            .marker_recency_detector
            .evaluate_activity(session_directory, modified_at, reference_now)
            .reasons;
        if let Some(reg_reason) = self.registry_active_reason(session_directory) {
            reasons.push(reg_reason);
        }
        SessionActivityVerdict { reasons }
    }
}

fn validated_descendant_path(
    relative_path: &str,
    workspace_root: &Path,
    normalized_root: &str,
    case_insensitive: bool,
) -> Option<PathBuf> {
    let trimmed = relative_path.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || PlatformPath::has_windows_drive_prefix(trimmed)
    {
        return None;
    }
    let segments: Vec<&str> = trimmed
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() || segments.iter().any(|s| *s == "." || *s == "..") {
        return None;
    }
    let mut path = workspace_root.to_path_buf();
    for seg in segments {
        path.push(seg);
    }
    let normalized_task = normalized_path_key(&path, case_insensitive);
    if normalized_task == normalized_root
        || !PlatformPath::is_equal_or_descendant(
            &normalized_task,
            normalized_root,
            case_insensitive,
        )
    {
        return None;
    }
    Some(path)
}

fn normalized_path_key(path: &Path, case_insensitive: bool) -> String {
    let norm = PlatformPath::normalize_path(path);
    if case_insensitive {
        norm.to_lowercase()
    } else {
        norm
    }
}
