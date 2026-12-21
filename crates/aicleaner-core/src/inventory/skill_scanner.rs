use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;

use crate::inventory::models::{
    InventorySourceKind, InventorySourceStatus, InventoryTrustTier, ResolvedInventorySource,
    SkillEntity, SkillEntityKey, SkillMount, UnlinkedMountKind, UnlinkedSkillMount,
};
use crate::platform::{
    FileIdentity, FileKind, FileTimestamp, PlatformAdapter, PlatformFileError, PlatformKind,
    PlatformPath, ReadOnlyFileReader,
};
use crate::safety::SafetyGuard;
use crate::utilities::{sha256_hex, Sha256Hasher};

/// Output produced by a single read-only `SkillInventoryScanner::scan` run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillScanOutput {
    pub entities: Vec<SkillEntity>,
    pub unlinked_mounts: Vec<UnlinkedSkillMount>,
    pub source_statuses: HashMap<String, InventorySourceStatus>,
    /// entryID -> frontmatter `metadata.requires.bins`（已清洗）。scanner 不探测，只负责解析。
    pub requires_bins_by_entry_id: HashMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct DirMetricsCacheKey {
    volume_id: u64,
    file_id: u64,
    file_id_high: u64,
    modified_timestamp: FileTimestamp,
}

#[derive(Debug, Clone)]
pub struct SkillDirMetrics {
    pub size_bytes: i64,
    pub reclaimable_bytes: i64,
    pub shared_bytes: i64,
    pub file_count: usize,
    pub content_hash: String,
}

struct FrontmatterMetadata {
    name: Option<String>,
    description: Option<String>,
    version: Option<String>,
    requires_bins: Vec<String>,
}

struct HashEntry {
    rel_path: String,
    kind: &'static str,
    digest: String,
}

struct PendingMount {
    target_key: SkillEntityKey,
    target_path: PathBuf,
    target_identity: FileIdentity,
    mount: SkillMount,
}

struct EntityRecord {
    entity: SkillEntity,
    mounts: Vec<SkillMount>,
}

#[derive(Deserialize)]
struct SkillLockDocument {
    skills: Option<HashMap<String, serde_json::Value>>,
}

/// Read-only scanner for validated `skillsRoot` inventory sources
/// (1:1 port of Swift `SkillInventoryScanner`).
pub struct SkillInventoryScanner;

impl SkillInventoryScanner {
    const MAX_FRONTMATTER_BYTES: usize = 4 * 1024;
    const MAX_LOCK_FILE_BYTES: usize = 2 * 1024 * 1024;
    const READ_CHUNK_SIZE: usize = 64 * 1024;
    const MAX_DIRECTORY_DEPTH: usize = 32;
    const MAX_DIRECTORY_FILE_COUNT: usize = 20_000;
    const MAX_DIRECTORY_HASHED_BYTES: i64 = 256 * 1024 * 1024;

    pub fn scan(
        sources: &[ResolvedInventorySource],
        platform: &Arc<dyn PlatformAdapter>,
        safety_guard: Option<&SafetyGuard>,
        is_cancelled: &dyn Fn() -> bool,
    ) -> SkillScanOutput {
        let owned_guard;
        let guard_policy: &SafetyGuard = match safety_guard {
            Some(g) => g,
            None => {
                owned_guard = SafetyGuard::new(Arc::clone(platform), None, HashSet::new());
                &owned_guard
            }
        };
        let p = platform.as_ref();
        let ci = p.paths_are_case_insensitive();
        let lock_skill_names = Self::read_skill_lock_names(p);

        let raw_agents_skills = p.home_directory().join(".agents").join("skills");
        let resolved_agents_skills = p
            .resolve_symlinks(&p.home_directory())
            .join(".agents")
            .join("skills");
        let mut agents_skills_keys: HashSet<String> = HashSet::new();
        agents_skills_keys.insert(PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&raw_agents_skills),
            ci,
        ));
        agents_skills_keys.insert(PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&resolved_agents_skills),
            ci,
        ));

        let mut source_statuses: HashMap<String, InventorySourceStatus> = HashMap::new();
        let mut records: Vec<EntityRecord> = Vec::new();
        let mut record_index_by_key: HashMap<SkillEntityKey, usize> = HashMap::new();
        let mut pending_mounts: Vec<PendingMount> = Vec::new();
        let mut unlinked_mounts: Vec<UnlinkedSkillMount> = Vec::new();
        let mut metrics_cache: HashMap<DirMetricsCacheKey, SkillDirMetrics> = HashMap::new();
        let mut requires_bins_by_entry_id: HashMap<String, Vec<String>> = HashMap::new();

        for source in sources {
            if source.kind != InventorySourceKind::SkillsRoot {
                continue;
            }
            if is_cancelled() {
                break;
            }

            let root_identity = match p.identity(&source.path) {
                Ok(id) => id,
                Err(PlatformFileError::NotFound(_)) => {
                    source_statuses.insert(source.source_id.clone(), InventorySourceStatus::Empty);
                    continue;
                }
                Err(_) => {
                    source_statuses
                        .insert(source.source_id.clone(), InventorySourceStatus::Unreadable);
                    continue;
                }
            };

            if root_identity.kind != FileKind::Directory {
                source_statuses.insert(source.source_id.clone(), InventorySourceStatus::Unreadable);
                continue;
            }

            let children = match p.contents_of_directory(&source.path) {
                Ok(c) => c,
                Err(PlatformFileError::NotFound(_)) => {
                    source_statuses.insert(source.source_id.clone(), InventorySourceStatus::Empty);
                    continue;
                }
                Err(_) => {
                    source_statuses
                        .insert(source.source_id.clone(), InventorySourceStatus::Unreadable);
                    continue;
                }
            };

            let mut sorted_children = children;
            sorted_children.sort_by(|a, b| {
                PlatformPath::normalize_path(a)
                    .as_bytes()
                    .cmp(PlatformPath::normalize_path(b).as_bytes())
            });

            let mut discovered_count = 0usize;

            for child_path in sorted_children {
                if is_cancelled() {
                    break;
                }

                let Ok(child_identity) = p.identity(&child_path) else {
                    continue;
                };

                match child_identity.kind {
                    FileKind::Directory => {
                        discovered_count += 1;
                        let child_entity_key = SkillEntityKey {
                            volume_id: child_identity.volume_id,
                            file_id: child_identity.file_id,
                            file_id_high: child_identity.file_id_high,
                        };
                        if record_index_by_key.contains_key(&child_entity_key) {
                            continue;
                        }
                        let (entity, requires_bins) = Self::build_skill_entity(
                            &child_path,
                            &child_identity,
                            &source.source_id,
                            &source.client_id,
                            source.trust,
                            source.allows_cleanup,
                            &agents_skills_keys,
                            &lock_skill_names,
                            p,
                            &mut metrics_cache,
                            is_cancelled,
                        );
                        record_index_by_key.insert(entity.entity_key, records.len());
                        requires_bins_by_entry_id.insert(entity.entry_id.clone(), requires_bins);
                        records.push(EntityRecord {
                            entity,
                            mounts: Vec::new(),
                        });
                    }
                    FileKind::Symlink | FileKind::ReparsePoint { .. } => {
                        discovered_count += 1;
                        let child_norm = PlatformPath::normalize_path(&child_path);
                        let entry_id = Self::make_entry_id(&source.client_id, &child_norm);
                        let mount_name = PlatformPath::last_path_component(&child_norm);

                        let Some(raw_target) = p.read_link(&child_path).filter(|s| !s.is_empty())
                        else {
                            unlinked_mounts.push(UnlinkedSkillMount {
                                entry_id,
                                source_id: source.source_id.clone(),
                                client_id: source.client_id.clone(),
                                name: mount_name,
                                path: child_norm,
                                target_path: None,
                                kind: UnlinkedMountKind::Unresolved,
                                trust: source.trust,
                                allows_cleanup: source.allows_cleanup,
                                removable: false,
                            });
                            continue;
                        };

                        let target_path =
                            SafetyGuard::resolve_single_hop_link_target(&raw_target, &child_path);
                        let target_norm = PlatformPath::normalize_path(&target_path);

                        let target_identity = match p.identity(&target_path) {
                            Ok(id) => id,
                            Err(PlatformFileError::NotFound(_)) => {
                                unlinked_mounts.push(UnlinkedSkillMount {
                                    entry_id,
                                    source_id: source.source_id.clone(),
                                    client_id: source.client_id.clone(),
                                    name: mount_name,
                                    path: child_norm,
                                    target_path: Some(target_norm),
                                    kind: UnlinkedMountKind::Dangling,
                                    trust: source.trust,
                                    allows_cleanup: source.allows_cleanup,
                                    removable: false,
                                });
                                continue;
                            }
                            Err(_) => {
                                unlinked_mounts.push(UnlinkedSkillMount {
                                    entry_id,
                                    source_id: source.source_id.clone(),
                                    client_id: source.client_id.clone(),
                                    name: mount_name,
                                    path: child_norm,
                                    target_path: Some(target_norm),
                                    kind: UnlinkedMountKind::Unresolved,
                                    trust: source.trust,
                                    allows_cleanup: source.allows_cleanup,
                                    removable: false,
                                });
                                continue;
                            }
                        };

                        if target_identity.kind.is_link_or_reparse_point()
                            || target_identity.kind != FileKind::Directory
                            || Self::has_symlinked_ancestor(&target_path, p)
                        {
                            unlinked_mounts.push(UnlinkedSkillMount {
                                entry_id,
                                source_id: source.source_id.clone(),
                                client_id: source.client_id.clone(),
                                name: mount_name,
                                path: child_norm,
                                target_path: Some(target_norm),
                                kind: UnlinkedMountKind::Unresolved,
                                trust: source.trust,
                                allows_cleanup: source.allows_cleanup,
                                removable: false,
                            });
                            continue;
                        }

                        let mount = SkillMount {
                            entry_id,
                            source_id: source.source_id.clone(),
                            client_id: source.client_id.clone(),
                            name: mount_name,
                            path: child_norm,
                            target_path: target_norm,
                            trust: source.trust,
                            allows_cleanup: source.allows_cleanup,
                            removable: false,
                        };
                        let target_key = SkillEntityKey {
                            volume_id: target_identity.volume_id,
                            file_id: target_identity.file_id,
                            file_id_high: target_identity.file_id_high,
                        };
                        pending_mounts.push(PendingMount {
                            target_key,
                            target_path,
                            target_identity,
                            mount,
                        });
                    }
                    FileKind::Regular
                    | FileKind::Fifo
                    | FileKind::Socket
                    | FileKind::Device
                    | FileKind::Other => {}
                }
            }

            source_statuses.insert(
                source.source_id.clone(),
                if discovered_count == 0 {
                    InventorySourceStatus::Empty
                } else {
                    InventorySourceStatus::Ok
                },
            );
        }

        // Attach resolved mounts to their target entities (order-independent across sources).
        pending_mounts.sort_by(|a, b| {
            a.mount
                .client_id
                .as_bytes()
                .cmp(b.mount.client_id.as_bytes())
                .then_with(|| a.mount.path.as_bytes().cmp(b.mount.path.as_bytes()))
        });
        for pending in pending_mounts {
            if let Some(&existing_index) = record_index_by_key.get(&pending.target_key) {
                records[existing_index].mounts.push(pending.mount);
            } else {
                if !guard_policy
                    .validate_repo_scan_root(&pending.target_path)
                    .is_allowed()
                {
                    unlinked_mounts.push(UnlinkedSkillMount {
                        entry_id: pending.mount.entry_id,
                        source_id: pending.mount.source_id,
                        client_id: pending.mount.client_id,
                        name: pending.mount.name,
                        path: pending.mount.path,
                        target_path: Some(pending.mount.target_path),
                        kind: UnlinkedMountKind::Unresolved,
                        trust: pending.mount.trust,
                        allows_cleanup: pending.mount.allows_cleanup,
                        removable: false,
                    });
                    continue;
                }
                let (entity, requires_bins) = Self::build_skill_entity(
                    &pending.target_path,
                    &pending.target_identity,
                    &pending.mount.source_id,
                    &pending.mount.client_id,
                    pending.mount.trust,
                    false,
                    &agents_skills_keys,
                    &lock_skill_names,
                    p,
                    &mut metrics_cache,
                    is_cancelled,
                );
                let new_index = records.len();
                record_index_by_key.insert(pending.target_key, new_index);
                requires_bins_by_entry_id.insert(entity.entry_id.clone(), requires_bins);
                records.push(EntityRecord {
                    entity,
                    mounts: vec![pending.mount],
                });
            }
        }

        let mut final_entities: Vec<SkillEntity> = records
            .into_iter()
            .map(|mut record| {
                record
                    .mounts
                    .sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
                let count = record.mounts.len();
                let mut e = record.entity;
                e.mounts = record.mounts;
                e.dependent_mount_count = count;
                e
            })
            .collect();
        final_entities.sort_by(|a, b| {
            a.path
                .as_bytes()
                .cmp(b.path.as_bytes())
                .then_with(|| a.client_id.as_bytes().cmp(b.client_id.as_bytes()))
        });

        unlinked_mounts.sort_by(|a, b| {
            a.path
                .as_bytes()
                .cmp(b.path.as_bytes())
                .then_with(|| a.client_id.as_bytes().cmp(b.client_id.as_bytes()))
        });

        SkillScanOutput {
            entities: final_entities,
            unlinked_mounts,
            source_statuses,
            requires_bins_by_entry_id,
        }
    }

    // MARK: - Entity Construction

    #[allow(clippy::too_many_arguments)]
    fn build_skill_entity(
        dir_path: &Path,
        dir_identity: &FileIdentity,
        source_id: &str,
        client_id: &str,
        trust: InventoryTrustTier,
        allows_cleanup: bool,
        agents_skills_keys: &HashSet<String>,
        lock_skill_names: &HashSet<String>,
        platform: &dyn PlatformAdapter,
        metrics_cache: &mut HashMap<DirMetricsCacheKey, SkillDirMetrics>,
        is_cancelled: &dyn Fn() -> bool,
    ) -> (SkillEntity, Vec<String>) {
        let normalized_path = PlatformPath::normalize_path(dir_path);
        let entry_id = Self::make_entry_id(client_id, &normalized_path);
        let entity_key = SkillEntityKey {
            volume_id: dir_identity.volume_id,
            file_id: dir_identity.file_id,
            file_id_high: dir_identity.file_id_high,
        };

        let dir_name = PlatformPath::last_path_component(&normalized_path);
        let frontmatter = Self::parse_frontmatter(dir_path, platform);
        let name = frontmatter.name.unwrap_or_else(|| dir_name.clone());

        let cache_key = DirMetricsCacheKey {
            volume_id: dir_identity.volume_id,
            file_id: dir_identity.file_id,
            file_id_high: dir_identity.file_id_high,
            modified_timestamp: dir_identity.modified_timestamp,
        };
        let metrics = if let Some(cached) = metrics_cache.get(&cache_key) {
            cached.clone()
        } else {
            let computed = Self::compute_directory_metrics(dir_path, platform, is_cancelled);
            if !is_cancelled() {
                metrics_cache.insert(cache_key, computed.clone());
            }
            computed
        };

        let parent_norm = PlatformPath::parent(&normalized_path).unwrap_or_default();
        let parent_key =
            PlatformPath::comparison_key(&parent_norm, platform.paths_are_case_insensitive());
        let is_under_agents_skills = agents_skills_keys.contains(&parent_key);
        let norm_dir_name = if platform.paths_are_case_insensitive() {
            dir_name.to_lowercase()
        } else {
            dir_name
        };
        let norm_name = if platform.paths_are_case_insensitive() {
            name.to_lowercase()
        } else {
            name.clone()
        };
        let managed_by_lock = is_under_agents_skills
            && (lock_skill_names.contains(&norm_dir_name) || lock_skill_names.contains(&norm_name));

        (
            SkillEntity {
                entry_id,
                source_id: source_id.to_string(),
                client_id: client_id.to_string(),
                entity_key,
                name,
                description: frontmatter.description,
                version: frontmatter.version,
                path: normalized_path,
                size_bytes: metrics.size_bytes,
                reclaimable_bytes: metrics.reclaimable_bytes,
                shared_bytes: metrics.shared_bytes,
                file_count: metrics.file_count,
                modified_at: dir_identity.modified_timestamp,
                content_hash: metrics.content_hash,
                trust,
                allows_cleanup,
                managed_by_lock,
                mounts: Vec::new(),
                dependent_mount_count: 0,
                deps_missing: Vec::new(),
                deps_unknown: Vec::new(),
                removable: false,
            },
            frontmatter.requires_bins,
        )
    }

    fn make_entry_id(client_id: &str, normalized_path: &str) -> String {
        sha256_hex(format!("skill|{client_id}|{normalized_path}").as_bytes())
    }

    // MARK: - Ancestor Check

    fn has_symlinked_ancestor(target_path: &Path, platform: &dyn PlatformAdapter) -> bool {
        let ci = platform.paths_are_case_insensitive();
        let home_norm = PlatformPath::normalize_path(&platform.home_directory());
        let resolved_home_norm =
            PlatformPath::normalize_path(&platform.resolve_symlinks(&platform.home_directory()));
        let home_key = PlatformPath::comparison_key(&home_norm, ci);
        let resolved_home_key = PlatformPath::comparison_key(&resolved_home_norm, ci);

        let target_norm = PlatformPath::normalize_path(target_path);
        let Some(mut current_path) = target_path.parent().map(Path::to_path_buf) else {
            return false;
        };
        let mut previous_norm = target_norm;

        loop {
            let current_norm = PlatformPath::normalize_path(&current_path);
            if current_norm == previous_norm || PlatformPath::is_root(&current_norm) {
                break;
            }
            let current_key = PlatformPath::comparison_key(&current_norm, ci);
            if current_key == home_key || current_key == resolved_home_key {
                break;
            }
            if platform.platform() == PlatformKind::Macos
                && matches!(current_norm.as_str(), "/var" | "/tmp" | "/etc")
            {
                break;
            }

            if let Ok(ancestor_identity) = platform.identity(&current_path) {
                if ancestor_identity.kind.is_link_or_reparse_point() {
                    return true;
                }
            }

            previous_norm = current_norm;
            let Some(parent) = current_path.parent() else {
                break;
            };
            current_path = parent.to_path_buf();
        }

        false
    }

    // MARK: - Content Hash & Directory Metrics

    pub fn compute_directory_metrics(
        root_path: &Path,
        platform: &dyn PlatformAdapter,
        is_cancelled: &dyn Fn() -> bool,
    ) -> SkillDirMetrics {
        let mut stack: Vec<(PathBuf, String, usize)> = vec![(root_path.to_path_buf(), String::new(), 0)];
        let mut entries: Vec<HashEntry> = Vec::new();
        let mut size_bytes: i64 = 0;
        let mut reclaimable_bytes: i64 = 0;
        let mut shared_bytes: i64 = 0;
        let mut file_count: usize = 0;
        let mut hashed_bytes: i64 = 0;

        while let Some((current_path, rel_prefix, depth)) = stack.pop() {
            if is_cancelled() || file_count >= Self::MAX_DIRECTORY_FILE_COUNT {
                break;
            }
            let Ok(children) = platform.contents_of_directory(&current_path) else {
                continue;
            };

            for child_path in children {
                if is_cancelled() || file_count >= Self::MAX_DIRECTORY_FILE_COUNT {
                    break;
                }
                let Ok(identity) = platform.identity(&child_path) else {
                    continue;
                };

                let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(&child_path));
                let rel_path = if rel_prefix.is_empty() {
                    name
                } else {
                    format!("{rel_prefix}/{name}")
                };

                match identity.kind {
                    FileKind::Directory => {
                        if depth < Self::MAX_DIRECTORY_DEPTH {
                            stack.push((child_path, rel_path, depth + 1));
                        }
                    }
                    FileKind::Regular => {
                        let file_digest = if hashed_bytes < Self::MAX_DIRECTORY_HASHED_BYTES {
                            if let Some(mut reader) = platform.open_read_only_regular_file(&child_path) {
                                let mut hasher = Sha256Hasher::new();
                                while !is_cancelled()
                                    && hashed_bytes < Self::MAX_DIRECTORY_HASHED_BYTES
                                {
                                    let Some(chunk) = reader.read_up_to(Self::READ_CHUNK_SIZE) else {
                                        break;
                                    };
                                    if chunk.is_empty() {
                                        break;
                                    }
                                    let remaining = Self::MAX_DIRECTORY_HASHED_BYTES - hashed_bytes;
                                    if (chunk.len() as i64) <= remaining {
                                        hasher.update(&chunk);
                                        hashed_bytes += chunk.len() as i64;
                                    } else {
                                        hasher.update(&chunk[..remaining as usize]);
                                        hashed_bytes = Self::MAX_DIRECTORY_HASHED_BYTES;
                                        break;
                                    }
                                }
                                hasher.finalize_hex()
                            } else {
                                String::new()
                            }
                        } else {
                            String::new()
                        };
                        entries.push(HashEntry {
                            rel_path,
                            kind: "file",
                            digest: file_digest,
                        });
                        file_count += 1;
                        size_bytes += identity.size;
                        if identity.link_count.unwrap_or(1) > 1 {
                            shared_bytes += identity.size;
                        } else {
                            reclaimable_bytes += identity.size;
                        }
                    }
                    FileKind::Symlink | FileKind::ReparsePoint { .. } => {
                        let link_target = platform.read_link(&child_path).unwrap_or_default();
                        entries.push(HashEntry {
                            rel_path,
                            kind: "symlink",
                            digest: link_target,
                        });
                        file_count += 1;
                        size_bytes += identity.size;
                        if identity.link_count.unwrap_or(1) > 1 {
                            shared_bytes += identity.size;
                        } else {
                            reclaimable_bytes += identity.size;
                        }
                    }
                    FileKind::Fifo | FileKind::Socket | FileKind::Device | FileKind::Other => {}
                }
            }
        }

        entries.sort_by(|a, b| a.rel_path.as_bytes().cmp(b.rel_path.as_bytes()));

        let mut manifest = Vec::new();
        for entry in &entries {
            manifest.extend_from_slice(entry.rel_path.as_bytes());
            manifest.push(0);
            manifest.extend_from_slice(entry.kind.as_bytes());
            manifest.push(0);
            manifest.extend_from_slice(entry.digest.as_bytes());
            manifest.push(b'\n');
        }

        SkillDirMetrics {
            size_bytes,
            reclaimable_bytes,
            shared_bytes,
            file_count,
            content_hash: sha256_hex(&manifest),
        }
    }

    // MARK: - SKILL.md Frontmatter Parsing

    fn parse_frontmatter(dir_path: &Path, platform: &dyn PlatformAdapter) -> FrontmatterMetadata {
        let skill_md = dir_path.join("SKILL.md");
        let Some(mut reader) = platform.open_read_only_regular_file(&skill_md) else {
            return FrontmatterMetadata {
                name: None,
                description: None,
                version: None,
                requires_bins: Vec::new(),
            };
        };

        let raw_data = Self::read_all_data(reader.as_mut(), Some(Self::MAX_FRONTMATTER_BYTES));
        if raw_data.is_empty() {
            return FrontmatterMetadata {
                name: None,
                description: None,
                version: None,
                requires_bins: Vec::new(),
            };
        }

        let mut text = String::from_utf8_lossy(&raw_data).into_owned();
        if let Some(stripped) = text.strip_prefix('\u{FEFF}') {
            text = stripped.to_string();
        }
        text = text.replace("\r\n", "\n").replace('\r', "\n");

        let mut lines = text.split('\n');
        let Some(first_line) = lines.next() else {
            return FrontmatterMetadata {
                name: None,
                description: None,
                version: None,
                requires_bins: Vec::new(),
            };
        };
        if first_line.trim_matches([' ', '\t']) != "---" {
            return FrontmatterMetadata {
                name: None,
                description: None,
                version: None,
                requires_bins: Vec::new(),
            };
        }

        let mut frontmatter_lines: Vec<&str> = Vec::new();
        let mut found_closing = false;
        for line in lines {
            let trimmed = line.trim_matches([' ', '\t']);
            if trimmed == "---" || trimmed == "..." {
                found_closing = true;
                break;
            }
            frontmatter_lines.push(line);
        }

        if !found_closing {
            return FrontmatterMetadata {
                name: None,
                description: None,
                version: None,
                requires_bins: Vec::new(),
            };
        }

        let mut name: Option<String> = None;
        let mut description: Option<String> = None;
        let mut version: Option<String> = None;

        for &line in &frontmatter_lines {
            let Some(first_ch) = line.chars().next() else {
                continue;
            };
            if matches!(first_ch, ' ' | '\t' | '#') {
                continue;
            }
            let Some(colon) = line.find(':') else {
                continue;
            };
            let key = line[..colon].trim_matches([' ', '\t']).to_lowercase();
            let raw_val = line[colon + 1..].trim_matches([' ', '\t']);
            let cleaned = Self::strip_matching_quotes(raw_val);
            if cleaned.is_empty() {
                continue;
            }

            match key.as_str() {
                "name" => {
                    if name.is_none() {
                        name = Some(cleaned);
                    }
                }
                "description" => {
                    if description.is_none() {
                        description = Some(cleaned);
                    }
                }
                "version" => {
                    if version.is_none() {
                        version = Some(cleaned);
                    }
                }
                _ => {}
            }
        }

        FrontmatterMetadata {
            name,
            description,
            version,
            requires_bins: Self::parse_requires_bins(&frontmatter_lines),
        }
    }

    pub fn parse_requires_bins(frontmatter_lines: &[&str]) -> Vec<String> {
        let mut metadata_indent: Option<usize> = None;
        let mut requires_indent: Option<usize> = None;

        for &line in frontmatter_lines {
            let indent = line.chars().take_while(|&c| c == ' ' || c == '\t').count();
            let content = line.trim_start_matches([' ', '\t']).trim();
            if content.is_empty() || content.starts_with('#') {
                continue;
            }

            if let Some(m) = metadata_indent {
                if indent <= m {
                    metadata_indent = None;
                    requires_indent = None;
                } else if let Some(r) = requires_indent {
                    if indent <= r {
                        requires_indent = None;
                    }
                }
            }

            if metadata_indent.is_none() {
                if content == "metadata:" || content.starts_with("metadata:") {
                    metadata_indent = Some(indent);
                }
                continue;
            }
            let Some(m) = metadata_indent else {
                continue;
            };
            if indent <= m {
                continue;
            }

            if requires_indent.is_none() {
                if content.starts_with("requires:") {
                    requires_indent = Some(indent);
                }
                continue;
            }
            let Some(r) = requires_indent else {
                continue;
            };
            if indent <= r {
                continue;
            }

            if let Some(rest) = content.strip_prefix("bins:") {
                let raw = rest.trim();
                return Self::parse_inline_string_array(raw)
                    .into_iter()
                    .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\'))
                    .collect();
            }
        }
        Vec::new()
    }

    fn parse_inline_string_array(raw: &str) -> Vec<String> {
        let Some(after_open) = raw.strip_prefix('[') else {
            return Vec::new();
        };
        let mut quote: Option<char> = None;
        let mut previous = ' ';
        let mut closing_byte_idx: Option<usize> = None;
        for (idx, ch) in after_open.char_indices() {
            if let Some(open) = quote {
                if ch == open && !(open == '"' && previous == '\\') {
                    quote = None;
                }
            } else if ch == '"' || ch == '\'' {
                quote = Some(ch);
            } else if ch == ']' {
                closing_byte_idx = Some(idx);
                break;
            }
            previous = ch;
        }
        let Some(end) = closing_byte_idx else {
            return Vec::new();
        };
        let body = &after_open[..end];
        if body.trim().is_empty() {
            return Vec::new();
        }
        body.split(',')
            .map(|piece| {
                piece
                    .trim()
                    .trim_matches(['"', '\''])
                    .trim()
                    .to_string()
            })
            .collect()
    }

    fn strip_matching_quotes(value: &str) -> String {
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value[1..value.len() - 1].trim_matches([' ', '\t']).to_string()
        } else {
            value.to_string()
        }
    }

    // MARK: - ~/.agents/.skill-lock.json

    fn read_skill_lock_names(platform: &dyn PlatformAdapter) -> HashSet<String> {
        let lock_path = platform
            .home_directory()
            .join(".agents")
            .join(".skill-lock.json");
        let Some(mut reader) = platform.open_read_only_regular_file(&lock_path) else {
            return HashSet::new();
        };
        let data = Self::read_all_data(reader.as_mut(), Some(Self::MAX_LOCK_FILE_BYTES));
        if data.is_empty() {
            return HashSet::new();
        }
        let Ok(doc) = serde_json::from_slice::<SkillLockDocument>(&data) else {
            return HashSet::new();
        };
        let Some(skills) = doc.skills else {
            return HashSet::new();
        };
        if platform.paths_are_case_insensitive() {
            skills.into_keys().map(|k| k.to_lowercase()).collect()
        } else {
            skills.into_keys().collect()
        }
    }

    fn read_all_data(reader: &mut dyn ReadOnlyFileReader, max_bytes: Option<usize>) -> Vec<u8> {
        let mut result = Vec::new();
        loop {
            let count = match max_bytes {
                Some(limit) => {
                    let remaining = limit.saturating_sub(result.len());
                    if remaining == 0 {
                        break;
                    }
                    Self::READ_CHUNK_SIZE.min(remaining)
                }
                None => Self::READ_CHUNK_SIZE,
            };
            let Some(chunk) = reader.read_up_to(count) else {
                break;
            };
            if chunk.is_empty() {
                break;
            }
            result.extend_from_slice(&chunk);
        }
        result
    }
}
