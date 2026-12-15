use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::inventory::models::{
    InventoryCleanupPlan, InventorySnapshot, InventorySourceKind, PlanGroup, PlannedRemoval,
    PlannedRemovalKind, ResolvedInventorySource, SkillDedupeGroupKind, SkillEntity,
    SkillEntityKey, SkippedRemoval, UnlinkedMountKind, UnlinkedSkillMount,
};
use crate::inventory::skill_scanner::SkillInventoryScanner;
use crate::models::{
    CleanableItem, CleanupFailure, CleanupRecommendation, CleanupResult, LocalizedMessage,
    LocalizedParam, RuleSafetyProfile, ScanCategory, TrashedItemRecord,
};
use crate::platform::{
    FileKind, FileTimestamp, PlatformAdapter, PlatformFileError, PlatformPath,
};
use crate::safety::{FileCleanupSnapshot, SafetyGuard, TrashCleaner, TrashOptions};
use crate::storage::{ExcludedItemMatcher, ExcludedItemStore};
use crate::utilities::generate_uuid_v4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InventoryCleanerError {
    /// Some IDs are unknown, not `removable`, empty, or duplicated. The payload lists the offending IDs (sorted).
    InvalidEntryIDs(Vec<String>),
    /// A plan premise no longer holds (revision / kept copy / dependents). Nothing has been moved.
    PremiseFailed {
        reason: String,
        message: LocalizedMessage,
    },
}

impl fmt::Display for InventoryCleanerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidEntryIDs(ids) => write!(f, "Invalid inventory entry IDs: {ids:?}"),
            Self::PremiseFailed { reason, .. } => write!(f, "{reason}"),
        }
    }
}

impl std::error::Error for InventoryCleanerError {}

#[derive(Debug, Clone)]
pub(crate) struct PreparedInventoryEntry {
    pub entry_id: String,
    pub group_id: String,
    pub path: PathBuf,
    pub kind: PlannedRemovalKind,
    pub bytes: i64,
    pub expected_content_hash: Option<String>,
    pub expected_link_target: Option<String>,
    pub captured_snapshot: Option<FileCleanupSnapshot>,
}

/// Immutable, token-bound plan produced by `preview` and consumed by `execute`.
#[derive(Debug, Clone)]
pub struct PreparedInventoryCleanup {
    pub token: String,
    pub revision: usize,
    pub sorted_entry_ids: Vec<String>,
    pub plan: InventoryCleanupPlan,
    pub(crate) prepared_entries: Vec<PreparedInventoryEntry>,
}

struct Candidate {
    entry_id: String,
    group_id: String,
    path: String,
    kind: PlannedRemovalKind,
    bytes: i64,
    content_hash: Option<String>,
}

enum ItemDriftCheck {
    Ok { live_reclaimable_bytes: Option<i64> },
    Drifted {
        reason: String,
        message: LocalizedMessage,
    },
}

/// Safe preview & execution engine for Skills deduplication and dangling symlink removal
/// (1:1 port of Swift `InventoryCleaner`).
#[derive(Clone)]
pub struct InventoryCleaner {
    platform: Arc<dyn PlatformAdapter>,
    safety_guard: SafetyGuard,
    trash_cleaner: Arc<TrashCleaner>,
    excluded_item_store: Option<ExcludedItemStore>,
}

impl InventoryCleaner {
    pub const CLIENT_ID: &'static str = "inventory";
    pub const RULE_ID: &'static str = "inventory.skill-dedupe";

    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        safety_guard: SafetyGuard,
        trash_cleaner: Arc<TrashCleaner>,
        excluded_item_store: Option<ExcludedItemStore>,
    ) -> Self {
        Self {
            platform,
            safety_guard,
            trash_cleaner,
            excluded_item_store,
        }
    }

    // MARK: - Preview

    pub fn preview(
        &self,
        entry_ids: &[String],
        snapshot: &InventorySnapshot,
        _sources: &[ResolvedInventorySource],
    ) -> Result<PreparedInventoryCleanup, InventoryCleanerError> {
        if entry_ids.is_empty() {
            return Err(InventoryCleanerError::InvalidEntryIDs(Vec::new()));
        }
        let mut unique_ids: HashSet<String> = HashSet::with_capacity(entry_ids.len());
        let mut duplicate_ids: HashSet<String> = HashSet::new();
        for id in entry_ids {
            if !unique_ids.insert(id.clone()) {
                duplicate_ids.insert(id.clone());
            }
        }
        if !duplicate_ids.is_empty() {
            let mut sorted: Vec<String> = duplicate_ids.into_iter().collect();
            sorted.sort();
            return Err(InventoryCleanerError::InvalidEntryIDs(sorted));
        }

        let candidates = self.eligible_candidates(&unique_ids, snapshot)?;
        let exclusion_skipped = self.precheck_exclusions(&candidates);
        let exclusion_skipped_ids: HashSet<&str> = exclusion_skipped
            .iter()
            .map(|s| s.entry_id.as_str())
            .collect();
        let mut remaining_ids: Vec<String> = unique_ids
            .iter()
            .filter(|id| !exclusion_skipped_ids.contains(id.as_str()))
            .cloned()
            .collect();
        remaining_ids.sort();

        let mut skipped = exclusion_skipped;
        skipped.extend(self.precheck_soft_protection(&remaining_ids, snapshot));
        let skipped_ids: HashSet<&str> = skipped.iter().map(|s| s.entry_id.as_str()).collect();

        let prepared_entries: Vec<PreparedInventoryEntry> = candidates
            .into_iter()
            .filter(|c| !skipped_ids.contains(c.entry_id.as_str()))
            .map(|candidate| {
                let path = PathBuf::from(&candidate.path);
                let expected_content_hash = if candidate.kind == PlannedRemovalKind::DuplicateCopy {
                    candidate.content_hash
                } else {
                    None
                };
                let expected_link_target = if candidate.kind == PlannedRemovalKind::DanglingMount {
                    self.platform.read_link(&path)
                } else {
                    None
                };
                let captured_snapshot =
                    FileCleanupSnapshot::capture(&path, self.platform.as_ref());
                PreparedInventoryEntry {
                    entry_id: candidate.entry_id,
                    group_id: candidate.group_id,
                    path,
                    kind: candidate.kind,
                    bytes: candidate.bytes,
                    expected_content_hash,
                    expected_link_target,
                    captured_snapshot,
                }
            })
            .collect();

        let removals: Vec<PlannedRemoval> = prepared_entries
            .iter()
            .map(|e| PlannedRemoval {
                entry_id: e.entry_id.clone(),
                group_id: e.group_id.clone(),
                path: PlatformPath::file_system_path(&e.path),
                kind: e.kind,
                bytes: e.bytes,
            })
            .collect();
        let groups = Self::build_groups(&removals, snapshot);
        let total_bytes: i64 = removals.iter().map(|r| r.bytes).sum();
        let plan = InventoryCleanupPlan {
            revision: snapshot.revision,
            groups,
            removals,
            skipped,
            total_bytes,
        };
        let mut sorted_entry_ids: Vec<String> = unique_ids.into_iter().collect();
        sorted_entry_ids.sort();

        Ok(PreparedInventoryCleanup {
            token: generate_uuid_v4(),
            revision: snapshot.revision,
            sorted_entry_ids,
            plan,
            prepared_entries,
        })
    }

    /// Top-level hard-protection & database pre-check (the directory itself + its direct children only, non-recursive).
    pub fn precheck_soft_protection(
        &self,
        entry_ids: &[String],
        snapshot: &InventorySnapshot,
    ) -> Vec<SkippedRemoval> {
        let mut entities_by_id: HashMap<&str, &SkillEntity> = HashMap::new();
        for e in &snapshot.skill_entities {
            entities_by_id.entry(e.entry_id.as_str()).or_insert(e);
        }
        let mut skipped = Vec::new();
        for id in entry_ids {
            let Some(&entity) = entities_by_id.get(id.as_str()) else {
                continue;
            };
            if !entity.removable {
                continue;
            }
            let dir_path = PathBuf::from(&entity.path);
            let dir_decision = self.safety_guard.validate_skill_copy_entry(&dir_path, true);
            if let Some(reason) = dir_decision.block_reason() {
                let mut params = BTreeMap::new();
                params.insert("reason".to_string(), dir_decision.nested_param(reason));
                skipped.push(SkippedRemoval {
                    entry_id: id.clone(),
                    path: entity.path.clone(),
                    reason: reason.to_string(),
                    reason_message: LocalizedMessage::with_params(
                        "inventory.cleanup.softProtected",
                        params,
                    ),
                });
                continue;
            }
            let children = self
                .platform
                .contents_of_directory(&dir_path)
                .unwrap_or_default();
            for child in children {
                let is_dir = matches!(
                    self.platform.identity(&child),
                    Ok(id) if id.kind == FileKind::Directory
                );
                let child_decision = self.safety_guard.validate_skill_copy_entry(&child, is_dir);
                if let Some(reason) = child_decision.block_reason() {
                    let child_name =
                        PlatformPath::last_path_component(&PlatformPath::normalize_path(&child));
                    let mut params = BTreeMap::new();
                    params.insert("name".to_string(), LocalizedParam::String(child_name.clone()));
                    params.insert("reason".to_string(), child_decision.nested_param(reason));
                    skipped.push(SkippedRemoval {
                        entry_id: id.clone(),
                        path: entity.path.clone(),
                        reason: format!("{child_name}: {reason}"),
                        reason_message: LocalizedMessage::with_params(
                            "inventory.cleanup.softProtectedChild",
                            params,
                        ),
                    });
                    break;
                }
            }
        }
        skipped
    }

    // MARK: - Execute

    pub fn execute(
        &self,
        prepared: &PreparedInventoryCleanup,
        snapshot: &InventorySnapshot,
        sources: &[ResolvedInventorySource],
    ) -> Result<CleanupResult, InventoryCleanerError> {
        // A1: revision must match the snapshot the plan was built from.
        if prepared.revision != snapshot.revision {
            return Err(InventoryCleanerError::PremiseFailed {
                reason: "盘点结果已更新，请重新预览".to_string(),
                message: LocalizedMessage::new("inventory.cleanup.staleRevision"),
            });
        }

        // A2: targeted re-verification — check only the kept copies referenced by this plan.
        let mut entities_by_id: HashMap<&str, &SkillEntity> = HashMap::new();
        for e in &snapshot.skill_entities {
            entities_by_id.entry(e.entry_id.as_str()).or_insert(e);
        }
        let mut kept_entity_keys: HashSet<SkillEntityKey> = HashSet::new();
        for group in &prepared.plan.groups {
            let Some(&planned_kept) = entities_by_id.get(group.kept_entry_id.as_str()) else {
                return Err(InventoryCleanerError::PremiseFailed {
                    reason: "保留项已不存在，请重新盘点".to_string(),
                    message: LocalizedMessage::new("inventory.cleanup.keptVanished"),
                });
            };
            let kept_path = PathBuf::from(&planned_kept.path);
            let Ok(kept_identity) = self.platform.identity(&kept_path) else {
                return Err(InventoryCleanerError::PremiseFailed {
                    reason: "保留项已不存在，请重新盘点".to_string(),
                    message: LocalizedMessage::new("inventory.cleanup.keptVanished"),
                });
            };
            if kept_identity.kind != FileKind::Directory {
                return Err(InventoryCleanerError::PremiseFailed {
                    reason: "保留项已不存在，请重新盘点".to_string(),
                    message: LocalizedMessage::new("inventory.cleanup.keptVanished"),
                });
            }
            let current_key = SkillEntityKey {
                volume_id: kept_identity.volume_id,
                file_id: kept_identity.file_id,
                file_id_high: kept_identity.file_id_high,
            };
            let metrics = SkillInventoryScanner::compute_directory_metrics(
                &kept_path,
                self.platform.as_ref(),
                &|| false,
            );
            if current_key != planned_kept.entity_key
                || metrics.content_hash != planned_kept.content_hash
            {
                return Err(InventoryCleanerError::PremiseFailed {
                    reason: "保留项内容已变化，请重新盘点".to_string(),
                    message: LocalizedMessage::new("inventory.cleanup.keptChanged"),
                });
            }
            kept_entity_keys.insert(current_key);
        }

        // Defense-in-depth: never trash a removal candidate resolving to the same physical inode as a kept copy.
        for entry in &prepared.prepared_entries {
            if entry.kind != PlannedRemovalKind::DuplicateCopy {
                continue;
            }
            if let Some(&candidate_entity) = entities_by_id.get(entry.entry_id.as_str()) {
                if kept_entity_keys.contains(&candidate_entity.entity_key) {
                    return Err(InventoryCleanerError::PremiseFailed {
                        reason: "候选副本与保留项指向同一物理目录，请重新盘点".to_string(),
                        message: LocalizedMessage::new("inventory.cleanup.keptChanged"),
                    });
                }
            }
            if let Ok(live_identity) = self.platform.identity(&entry.path) {
                let live_key = SkillEntityKey {
                    volume_id: live_identity.volume_id,
                    file_id: live_identity.file_id,
                    file_id_high: live_identity.file_id_high,
                };
                if kept_entity_keys.contains(&live_key) {
                    return Err(InventoryCleanerError::PremiseFailed {
                        reason: "候选副本与保留项指向同一物理目录，请重新盘点".to_string(),
                        message: LocalizedMessage::new("inventory.cleanup.keptChanged"),
                    });
                }
            }
        }

        // A3: lightweight symlink-only scan across all declared skills roots.
        let removal_target_keys: HashSet<SkillEntityKey> = prepared
            .prepared_entries
            .iter()
            .filter(|e| e.kind == PlannedRemovalKind::DuplicateCopy)
            .filter_map(|e| entities_by_id.get(e.entry_id.as_str()).map(|ent| ent.entity_key))
            .collect();
        if !removal_target_keys.is_empty()
            && self.has_dependent_mount(&removal_target_keys, sources)
        {
            return Err(InventoryCleanerError::PremiseFailed {
                reason: "候选副本已被其他挂载依赖，请重新盘点".to_string(),
                message: LocalizedMessage::new("inventory.cleanup.dependentAppeared"),
            });
        }

        // B-class: per-item drift -> skip that item only.
        let declared_root_keys =
            SafetyGuard::skill_mount_root_keys(sources, self.platform.as_ref());
        let mut items: Vec<CleanableItem> = Vec::new();
        let mut failures: Vec<CleanupFailure> = Vec::new();
        let mut live_reclaimable_bytes_by_item_id: HashMap<String, i64> = HashMap::new();

        for entry in &prepared.prepared_entries {
            let item = Self::make_cleanable_item(entry);
            match self.verify_item_drift(entry, &declared_root_keys) {
                ItemDriftCheck::Drifted { reason, message } => {
                    failures.push(CleanupFailure::new(item, reason, Some(message)));
                }
                ItemDriftCheck::Ok {
                    live_reclaimable_bytes,
                } => {
                    if let Some(bytes) = live_reclaimable_bytes {
                        live_reclaimable_bytes_by_item_id.insert(item.id.clone(), bytes);
                    }
                    items.push(item);
                }
            }
        }

        let (excluded_load_error, excluded_matcher): (bool, Option<ExcludedItemMatcher>) =
            match &self.excluded_item_store {
                None => (false, None),
                Some(store) => match store.load_checked() {
                    Ok(records) => {
                        let matcher = ExcludedItemMatcher::from_records(
                            &records,
                            Some(self.platform.paths_are_case_insensitive()),
                        );
                        (false, Some(matcher))
                    }
                    Err(_) => (true, None),
                },
            };

        let excl_closure = |path: &Path, is_dir: bool| -> bool {
            excluded_matcher
                .as_ref()
                .is_some_and(|m| m.blocks_cleanup(path, is_dir))
        };
        let options = TrashOptions {
            excluded_load_error,
            excluded_blocks: excluded_matcher.as_ref().map(|_| &excl_closure as &dyn Fn(&Path, bool) -> bool),
            ..TrashOptions::default()
        };
        let base = self.trash_cleaner.trash_with_options(&items, options);

        let adjusted_trashed: Vec<TrashedItemRecord> = base
            .trashed_items
            .into_iter()
            .map(|mut record| {
                if record.item.safety_profile == RuleSafetyProfile::SkillMount {
                    record.trashed_bytes = 0;
                } else if record.item.safety_profile == RuleSafetyProfile::SkillCopy {
                    if let Some(&live_bytes) = live_reclaimable_bytes_by_item_id.get(&record.item.id)
                    {
                        record.trashed_bytes = live_bytes;
                    }
                }
                record
            })
            .collect();
        let freed_bytes: i64 = adjusted_trashed.iter().map(|r| r.trashed_bytes).sum();
        let mut combined_failures = base.failed_items;
        combined_failures.extend(failures);

        Ok(CleanupResult {
            trashed_items: adjusted_trashed,
            skipped_protected_items: base.skipped_protected_items,
            failed_items: combined_failures,
            freed_bytes,
            completed_at: base.completed_at,
            session_guard: base.session_guard,
        })
    }

    // MARK: - Private

    fn precheck_exclusions(&self, candidates: &[Candidate]) -> Vec<SkippedRemoval> {
        let Some(ref store) = self.excluded_item_store else {
            return Vec::new();
        };
        let matcher = match store.load_checked() {
            Ok(records) => ExcludedItemMatcher::from_records(
                &records,
                Some(self.platform.paths_are_case_insensitive()),
            ),
            Err(_) => {
                return candidates
                    .iter()
                    .map(|c| SkippedRemoval {
                        entry_id: c.entry_id.clone(),
                        path: c.path.clone(),
                        reason: "无法读取排除清单，为安全起见已跳过".to_string(),
                        reason_message: LocalizedMessage::new(
                            "core.cleanup.exclusionStoreReadFailed",
                        ),
                    })
                    .collect();
            }
        };
        if matcher.is_empty() {
            return Vec::new();
        }
        let mut skipped = Vec::new();
        for c in candidates {
            let is_dir = c.kind == PlannedRemovalKind::DuplicateCopy;
            let path = PathBuf::from(&c.path);
            if matcher.blocks_cleanup(&path, is_dir) {
                skipped.push(SkippedRemoval {
                    entry_id: c.entry_id.clone(),
                    path: c.path.clone(),
                    reason: "已在排除清单中，已跳过".to_string(),
                    reason_message: LocalizedMessage::new("core.cleanup.excluded"),
                });
            }
        }
        skipped
    }

    fn eligible_candidates(
        &self,
        ids: &HashSet<String>,
        snapshot: &InventorySnapshot,
    ) -> Result<Vec<Candidate>, InventoryCleanerError> {
        let mut candidates = Vec::new();
        let mut invalid = Vec::new();
        let mut entities_by_id: HashMap<&str, &SkillEntity> = HashMap::new();
        for e in &snapshot.skill_entities {
            entities_by_id.entry(e.entry_id.as_str()).or_insert(e);
        }
        let mut unlinked_by_id: HashMap<&str, &UnlinkedSkillMount> = HashMap::new();
        for m in &snapshot.unlinked_mounts {
            unlinked_by_id.entry(m.entry_id.as_str()).or_insert(m);
        }

        let mut sorted_ids: Vec<&String> = ids.iter().collect();
        sorted_ids.sort();

        for id in sorted_ids {
            if let Some(&entity) = entities_by_id.get(id.as_str()) {
                if entity.removable {
                    let Some(group) = snapshot.skill_groups.iter().find(|g| {
                        g.kind == SkillDedupeGroupKind::DuplicateCopies
                            && g.removable_entity_ids.contains(id)
                    }) else {
                        invalid.push(id.clone());
                        continue;
                    };
                    if let Some(ref kept_id) = group.kept_entity_id {
                        if let Some(&kept_entity) = entities_by_id.get(kept_id.as_str()) {
                            if entity.entity_key == kept_entity.entity_key {
                                invalid.push(id.clone());
                                continue;
                            }
                        }
                    }
                    candidates.push(Candidate {
                        entry_id: id.clone(),
                        group_id: group.group_id.clone(),
                        path: entity.path.clone(),
                        kind: PlannedRemovalKind::DuplicateCopy,
                        bytes: entity.reclaimable_bytes,
                        content_hash: Some(entity.content_hash.clone()),
                    });
                    continue;
                }
            }
            if let Some(&mount) = unlinked_by_id.get(id.as_str()) {
                if mount.kind == UnlinkedMountKind::Dangling && mount.removable {
                    candidates.push(Candidate {
                        entry_id: id.clone(),
                        group_id: format!("dangling:{id}"),
                        path: mount.path.clone(),
                        kind: PlannedRemovalKind::DanglingMount,
                        bytes: 0,
                        content_hash: None,
                    });
                    continue;
                }
            }
            invalid.push(id.clone());
        }

        if !invalid.is_empty() {
            return Err(InventoryCleanerError::InvalidEntryIDs(invalid));
        }
        Ok(candidates)
    }

    fn build_groups(removals: &[PlannedRemoval], snapshot: &InventorySnapshot) -> Vec<PlanGroup> {
        let mut group_ids: Vec<String> = removals
            .iter()
            .filter(|r| r.kind == PlannedRemovalKind::DuplicateCopy)
            .map(|r| r.group_id.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        group_ids.sort();

        let mut entities_by_id: HashMap<&str, &SkillEntity> = HashMap::new();
        for e in &snapshot.skill_entities {
            entities_by_id.entry(e.entry_id.as_str()).or_insert(e);
        }

        group_ids
            .into_iter()
            .filter_map(|group_id| {
                let group = snapshot
                    .skill_groups
                    .iter()
                    .find(|g| g.group_id == group_id)?;
                let kept_id = group.kept_entity_id.as_ref()?;
                let kept_path = entities_by_id.get(kept_id.as_str())?.path.clone();
                Some(PlanGroup {
                    group_id,
                    name: group.name.clone(),
                    kept_entry_id: kept_id.clone(),
                    kept_path,
                })
            })
            .collect()
    }

    fn verify_item_drift(
        &self,
        entry: &PreparedInventoryEntry,
        declared_root_keys: &HashSet<String>,
    ) -> ItemDriftCheck {
        let path = &entry.path;
        let Ok(identity) = self.platform.identity(path) else {
            return ItemDriftCheck::Drifted {
                reason: "条目不存在或已被外部移除".to_string(),
                message: LocalizedMessage::new("core.cleanup.missingOrRemoved"),
            };
        };

        // B4: still a direct child of a declared skills root, and parent itself is still a real directory.
        let Some(parent_path) = path.parent() else {
            return ItemDriftCheck::Drifted {
                reason: "条目已不在 skills 根内，请重新盘点".to_string(),
                message: LocalizedMessage::new("inventory.cleanup.outsideRoot"),
            };
        };
        let ci = self.platform.paths_are_case_insensitive();
        let raw_parent_key =
            PlatformPath::comparison_key(&PlatformPath::normalize_path(parent_path), ci);
        let norm_parent_key = PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&SafetyGuard::normalize_temp_path(
                parent_path,
                self.platform.as_ref(),
            )),
            ci,
        );
        let parent_is_dir = matches!(
            self.platform.identity(parent_path),
            Ok(id) if id.kind == FileKind::Directory
        );
        if (!declared_root_keys.contains(&raw_parent_key)
            && !declared_root_keys.contains(&norm_parent_key))
            || !parent_is_dir
        {
            return ItemDriftCheck::Drifted {
                reason: "条目已不在 skills 根内，请重新盘点".to_string(),
                message: LocalizedMessage::new("inventory.cleanup.outsideRoot"),
            };
        }

        match entry.kind {
            PlannedRemovalKind::DuplicateCopy => {
                if identity.kind != FileKind::Directory {
                    return ItemDriftCheck::Drifted {
                        reason: "条目类型已变化，请重新盘点".to_string(),
                        message: LocalizedMessage::new("inventory.cleanup.kindChanged"),
                    };
                }
                if let Some(ref snap) = entry.captured_snapshot {
                    if let Some(root_drift) =
                        snap.root_identity_change_reason(path, self.platform.as_ref())
                    {
                        return ItemDriftCheck::Drifted {
                            reason: root_drift.reason,
                            message: root_drift.localized,
                        };
                    }
                }
                let metrics = SkillInventoryScanner::compute_directory_metrics(
                    path,
                    self.platform.as_ref(),
                    &|| false,
                );
                if let Some(ref expected) = entry.expected_content_hash {
                    if &metrics.content_hash != expected {
                        return ItemDriftCheck::Drifted {
                            reason: "条目内容已变化，请重新盘点".to_string(),
                            message: LocalizedMessage::new("core.cleanup.itemModified"),
                        };
                    }
                }
                ItemDriftCheck::Ok {
                    live_reclaimable_bytes: Some(metrics.reclaimable_bytes),
                }
            }
            PlannedRemovalKind::DanglingMount => {
                if identity.kind != FileKind::Symlink {
                    return ItemDriftCheck::Drifted {
                        reason: "条目类型已变化，请重新盘点".to_string(),
                        message: LocalizedMessage::new("inventory.cleanup.kindChanged"),
                    };
                }
                let Some(target) = self.platform.read_link(path).filter(|s| !s.is_empty()) else {
                    return ItemDriftCheck::Drifted {
                        reason: "悬空链接目标已变化，请重新盘点".to_string(),
                        message: LocalizedMessage::new("inventory.cleanup.linkTargetChanged"),
                    };
                };
                if entry.expected_link_target.as_deref() != Some(target.as_str()) {
                    return ItemDriftCheck::Drifted {
                        reason: "悬空链接目标已变化，请重新盘点".to_string(),
                        message: LocalizedMessage::new("inventory.cleanup.linkTargetChanged"),
                    };
                }
                let resolved = SafetyGuard::resolve_single_hop_link_target(&target, path);
                match self.platform.identity(&resolved) {
                    Err(PlatformFileError::NotFound(_)) => {}
                    _ => {
                        return ItemDriftCheck::Drifted {
                            reason: "悬空链接目标已变化，请重新盘点".to_string(),
                            message: LocalizedMessage::new("inventory.cleanup.linkTargetChanged"),
                        };
                    }
                }
                if let Some(ref snap) = entry.captured_snapshot {
                    if let Some(root_drift) =
                        snap.root_identity_change_reason(path, self.platform.as_ref())
                    {
                        return ItemDriftCheck::Drifted {
                            reason: root_drift.reason,
                            message: root_drift.localized,
                        };
                    }
                }
                ItemDriftCheck::Ok {
                    live_reclaimable_bytes: None,
                }
            }
        }
    }

    fn has_dependent_mount(
        &self,
        target_entity_keys: &HashSet<SkillEntityKey>,
        sources: &[ResolvedInventorySource],
    ) -> bool {
        for source in sources {
            if source.kind != InventorySourceKind::SkillsRoot {
                continue;
            }
            let Ok(children) = self.platform.contents_of_directory(&source.path) else {
                continue;
            };
            for child_path in children {
                let Ok(child_identity) = self.platform.identity(&child_path) else {
                    continue;
                };
                if !child_identity.kind.is_link_or_reparse_point() {
                    continue;
                }
                let Some(raw_target) = self.platform.read_link(&child_path).filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let target_path =
                    SafetyGuard::resolve_single_hop_link_target(&raw_target, &child_path);
                let Ok(target_identity) = self.platform.identity(&target_path) else {
                    continue;
                };
                if target_identity.kind != FileKind::Directory {
                    continue;
                }
                let key = SkillEntityKey {
                    volume_id: target_identity.volume_id,
                    file_id: target_identity.file_id,
                    file_id_high: target_identity.file_id_high,
                };
                if target_entity_keys.contains(&key) {
                    return true;
                }
            }
        }
        false
    }

    fn make_cleanable_item(entry: &PreparedInventoryEntry) -> CleanableItem {
        let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(&entry.path));
        let mut item = CleanableItem::new(
            Self::CLIENT_ID,
            "技能与 MCP",
            Self::RULE_ID,
            name.clone(),
            name.clone(),
            entry.path.clone(),
            ScanCategory::Custom,
            Some(CleanupRecommendation::ReviewSuggested),
            "",
            entry.bytes,
            0,
            FileTimestamp::now(),
            entry.kind == PlannedRemovalKind::DuplicateCopy,
        );
        item.cleanup_snapshot = entry.captured_snapshot.clone();
        let mut params = BTreeMap::new();
        params.insert("name".to_string(), LocalizedParam::String(name));
        item.display_name_message = Some(LocalizedMessage::with_params(
            "inventory.cleanup.displayName",
            params,
        ));
        item.safety_profile = if entry.kind == PlannedRemovalKind::DanglingMount {
            RuleSafetyProfile::SkillMount
        } else {
            RuleSafetyProfile::SkillCopy
        };
        item
    }
}
