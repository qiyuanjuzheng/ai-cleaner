use std::cmp::Ordering;
use std::collections::HashMap;

use crate::inventory::models::{
    InventorySnapshot, InventorySourceStatus, InventorySourceSummary, McpServerEntry,
    RejectedInventorySource, ResolvedInventorySource, SkillDedupeGroup, SkillDedupeGroupKind,
    SkillEntity, SkillKeepRule, SkillMount, UnlinkedMountKind, UnlinkedSkillMount,
};
use crate::inventory::skill_scanner::SkillScanOutput;
use crate::inventory::source_catalog::InventorySourceCatalog;
use crate::platform::{FileTimestamp, PlatformKind, PlatformPath};
use crate::utilities::sha256_hex;

/// Plans skill deduplication groups, keep-rule selection, dependent-mount overrides,
/// lockfile protection, and platform-aware `removable` flags from a `SkillScanOutput`
/// (1:1 port of Swift `SkillDedupePlanner`).
pub struct SkillDedupePlanner;

impl SkillDedupePlanner {
    const MTIME_TIE_TOLERANCE_SECONDS: f64 = 1.0;

    #[allow(clippy::too_many_arguments)]
    pub fn plan(
        scan: &SkillScanOutput,
        sources: &[ResolvedInventorySource],
        platform: PlatformKind,
        keep_rule: SkillKeepRule,
        rejected_sources: Vec<RejectedInventorySource>,
        revision: usize,
        generated_at: FileTimestamp,
        mcp_servers: Vec<McpServerEntry>,
    ) -> InventorySnapshot {
        let mut source_allows_cleanup_by_id: HashMap<String, bool> =
            HashMap::with_capacity(sources.len());
        let mut source_summaries: Vec<InventorySourceSummary> = Vec::with_capacity(sources.len());

        for source in sources {
            source_allows_cleanup_by_id.insert(source.source_id.clone(), source.allows_cleanup);
            let status = scan
                .source_statuses
                .get(&source.source_id)
                .copied()
                .unwrap_or(InventorySourceStatus::Empty);
            source_summaries.push(InventorySourceSummary::from_source(source, status));
        }

        let mut entities_by_name: HashMap<&str, Vec<&SkillEntity>> = HashMap::new();
        for entity in &scan.entities {
            entities_by_name
                .entry(entity.name.as_str())
                .or_default()
                .push(entity);
        }
        let mut sorted_names: Vec<&str> = entities_by_name.keys().copied().collect();
        sorted_names.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));

        let mut removable_by_entry_id: HashMap<String, bool> = HashMap::new();
        let mut groups: Vec<SkillDedupeGroup> = Vec::new();

        for name in sorted_names {
            let Some(name_entities) = entities_by_name.get(name) else {
                continue;
            };
            if name_entities.is_empty() {
                continue;
            }

            if name_entities.len() == 1 {
                let entity = name_entities[0];
                removable_by_entry_id.insert(entity.entry_id.clone(), false);
                let kind = if entity.mounts.is_empty() {
                    SkillDedupeGroupKind::Standalone
                } else {
                    SkillDedupeGroupKind::SharedMounts
                };
                let ids = vec![entity.entry_id.clone()];
                groups.push(SkillDedupeGroup {
                    group_id: Self::make_group_id(kind, name, &ids),
                    name: name.to_string(),
                    kind,
                    entity_ids: ids,
                    kept_entity_id: Some(entity.entry_id.clone()),
                    removable_entity_ids: Vec::new(),
                    switched_for_dependents: false,
                    reclaimable_bytes: 0,
                });
                continue;
            }

            // Partition same-name entities by contentHash.
            let mut by_hash: HashMap<&str, Vec<&SkillEntity>> = HashMap::new();
            for &entity in name_entities {
                by_hash
                    .entry(entity.content_hash.as_str())
                    .or_default()
                    .push(entity);
            }
            let mut sorted_hashes: Vec<&str> = by_hash.keys().copied().collect();
            sorted_hashes.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));

            let mut divergent_entities: Vec<&SkillEntity> = Vec::new();

            for hash in sorted_hashes {
                let Some(bucket) = by_hash.get(hash) else {
                    continue;
                };
                if bucket.is_empty() {
                    continue;
                }
                if bucket.len() == 1 {
                    divergent_entities.push(bucket[0]);
                    continue;
                }

                // >= 2 entities with identical name and contentHash -> DuplicateCopies
                let sorted_bucket = Self::sort_entities_deterministically(bucket);
                let desired_kept = Self::select_preferred_entity(&sorted_bucket, keep_rule);

                let max_dependents = sorted_bucket
                    .iter()
                    .map(|e| e.mounts.len())
                    .max()
                    .unwrap_or(0);
                let (final_kept, switched_for_dependents) =
                    if desired_kept.mounts.is_empty() && max_dependents > 0 {
                        let top_dependent: Vec<&SkillEntity> = sorted_bucket
                            .iter()
                            .copied()
                            .filter(|e| e.mounts.len() == max_dependents)
                            .collect();
                        let picked = Self::select_preferred_entity(&top_dependent, keep_rule);
                        let switched = picked.entry_id != desired_kept.entry_id;
                        (picked, switched)
                    } else {
                        (desired_kept, false)
                    };

                let mut removable_ids: Vec<String> = Vec::new();
                let mut reclaimable_bytes: i64 = 0;

                for &entity in &sorted_bucket {
                    let is_removable = if entity.entry_id == final_kept.entry_id
                        || entity.entity_key == final_kept.entity_key
                    {
                        false
                    } else {
                        let source_allows = source_allows_cleanup_by_id
                            .get(&entity.source_id)
                            .copied()
                            .unwrap_or(entity.allows_cleanup);
                        source_allows
                            && entity.allows_cleanup
                            && entity.mounts.is_empty()
                            && !entity.managed_by_lock
                    };

                    removable_by_entry_id.insert(entity.entry_id.clone(), is_removable);
                    if is_removable {
                        removable_ids.push(entity.entry_id.clone());
                        reclaimable_bytes += entity.reclaimable_bytes;
                    }
                }

                let entity_ids: Vec<String> =
                    sorted_bucket.iter().map(|e| e.entry_id.clone()).collect();
                groups.push(SkillDedupeGroup {
                    group_id: Self::make_group_id(
                        SkillDedupeGroupKind::DuplicateCopies,
                        name,
                        &entity_ids,
                    ),
                    name: name.to_string(),
                    kind: SkillDedupeGroupKind::DuplicateCopies,
                    entity_ids,
                    kept_entity_id: Some(final_kept.entry_id.clone()),
                    removable_entity_ids: removable_ids,
                    switched_for_dependents,
                    reclaimable_bytes,
                });
            }

            if !divergent_entities.is_empty() {
                let sorted_divergent = Self::sort_entities_deterministically(&divergent_entities);
                for &entity in &sorted_divergent {
                    removable_by_entry_id.insert(entity.entry_id.clone(), false);
                }
                let entity_ids: Vec<String> =
                    sorted_divergent.iter().map(|e| e.entry_id.clone()).collect();
                groups.push(SkillDedupeGroup {
                    group_id: Self::make_group_id(
                        SkillDedupeGroupKind::NameCollision,
                        name,
                        &entity_ids,
                    ),
                    name: name.to_string(),
                    kind: SkillDedupeGroupKind::NameCollision,
                    entity_ids,
                    kept_entity_id: None,
                    removable_entity_ids: Vec::new(),
                    switched_for_dependents: false,
                    reclaimable_bytes: 0,
                });
            }
        }

        // Rebuild entities with computed dependentMountCount, non-removable live mounts, and removable flag.
        let all_refs: Vec<&SkillEntity> = scan.entities.iter().collect();
        let planned_entities: Vec<SkillEntity> = Self::sort_entities_deterministically(&all_refs)
            .into_iter()
            .map(|entity| {
                let normalized_mounts: Vec<SkillMount> = entity
                    .mounts
                    .iter()
                    .map(|mount| {
                        let mut m = mount.clone();
                        m.removable = false;
                        m
                    })
                    .collect();
                let dep_count = normalized_mounts.len();
                let mut next = entity.clone();
                next.mounts = normalized_mounts;
                next.dependent_mount_count = dep_count;
                next.removable = removable_by_entry_id
                    .get(&entity.entry_id)
                    .copied()
                    .unwrap_or(false);
                next
            })
            .collect();

        // Rebuild unlinked mounts with platform- and trust-aware removable flag.
        let mut sorted_unlinked = scan.unlinked_mounts.clone();
        sorted_unlinked.sort_by(|a, b| {
            a.path
                .as_bytes()
                .cmp(b.path.as_bytes())
                .then_with(|| a.client_id.as_bytes().cmp(b.client_id.as_bytes()))
                .then_with(|| a.entry_id.as_bytes().cmp(b.entry_id.as_bytes()))
        });
        let planned_unlinked_mounts: Vec<UnlinkedSkillMount> = sorted_unlinked
            .into_iter()
            .map(|mut mount| {
                mount.removable = match mount.kind {
                    UnlinkedMountKind::Unresolved => false,
                    UnlinkedMountKind::Dangling => {
                        let source_allows = source_allows_cleanup_by_id
                            .get(&mount.source_id)
                            .copied()
                            .unwrap_or(mount.allows_cleanup);
                        platform != PlatformKind::Windows && source_allows && mount.allows_cleanup
                    }
                };
                mount
            })
            .collect();

        groups.sort_by(|a, b| {
            a.name
                .as_bytes()
                .cmp(b.name.as_bytes())
                .then_with(|| a.kind.as_str().as_bytes().cmp(b.kind.as_str().as_bytes()))
                .then_with(|| a.group_id.as_bytes().cmp(b.group_id.as_bytes()))
        });

        InventorySnapshot {
            revision,
            generated_at,
            sources: source_summaries,
            rejected_sources,
            skill_entities: planned_entities,
            unlinked_mounts: planned_unlinked_mounts,
            skill_groups: groups,
            mcp_servers,
        }
    }

    // MARK: - Keep-Rule Selection & Tie-Breakers

    fn select_preferred_entity<'a>(
        entities: &[&'a SkillEntity],
        keep_rule: SkillKeepRule,
    ) -> &'a SkillEntity {
        debug_assert!(!entities.is_empty());
        if entities.len() == 1 {
            return entities[0];
        }
        match keep_rule {
            SkillKeepRule::KeepAgents => {
                let agents: Vec<&SkillEntity> = entities
                    .iter()
                    .copied()
                    .filter(|e| Self::is_agents_entity(e))
                    .collect();
                if !agents.is_empty() {
                    return Self::select_by_modified_time(&agents, true);
                }
                Self::select_by_modified_time(entities, true)
            }
            SkillKeepRule::KeepLatest => Self::select_by_modified_time(entities, true),
            SkillKeepRule::KeepOldest => Self::select_by_modified_time(entities, false),
        }
    }

    fn select_by_modified_time<'a>(
        candidates: &[&'a SkillEntity],
        prefer_latest: bool,
    ) -> &'a SkillEntity {
        let extreme = if prefer_latest {
            candidates
                .iter()
                .map(|e| e.modified_at)
                .max()
                .expect("non-empty candidates")
        } else {
            candidates
                .iter()
                .map(|e| e.modified_at)
                .min()
                .expect("non-empty candidates")
        };

        let mut tied: Vec<&SkillEntity> = candidates
            .iter()
            .copied()
            .filter(|e| {
                let delta = if prefer_latest {
                    extreme.as_secs_f64() - e.modified_at.as_secs_f64()
                } else {
                    e.modified_at.as_secs_f64() - extreme.as_secs_f64()
                };
                delta <= Self::MTIME_TIE_TOLERANCE_SECONDS
            })
            .collect();
        tied.sort_by(|a, b| Self::cmp_tie_break(a, b));
        tied[0]
    }

    /// Strict total-order tie-breaker:
    /// `~/.agents/skills` > shortest path > UTF-8 lexicographically smallest path > `entryID`.
    fn cmp_tie_break(lhs: &SkillEntity, rhs: &SkillEntity) -> Ordering {
        let lhs_agents = Self::is_agents_entity(lhs);
        let rhs_agents = Self::is_agents_entity(rhs);
        if lhs_agents != rhs_agents {
            return if lhs_agents {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        lhs.path
            .len()
            .cmp(&rhs.path.len())
            .then_with(|| lhs.path.as_bytes().cmp(rhs.path.as_bytes()))
            .then_with(|| lhs.entry_id.as_bytes().cmp(rhs.entry_id.as_bytes()))
    }

    fn is_agents_entity(entity: &SkillEntity) -> bool {
        if entity.client_id == InventorySourceCatalog::SHARED_LIBRARY_CLIENT_ID {
            return true;
        }
        PlatformPath::normalize(&entity.path)
            .to_lowercase()
            .contains("/.agents/skills/")
    }

    fn sort_entities_deterministically<'a>(entities: &[&'a SkillEntity]) -> Vec<&'a SkillEntity> {
        let mut sorted = entities.to_vec();
        sorted.sort_by(|a, b| {
            a.path
                .as_bytes()
                .cmp(b.path.as_bytes())
                .then_with(|| a.client_id.as_bytes().cmp(b.client_id.as_bytes()))
                .then_with(|| a.entry_id.as_bytes().cmp(b.entry_id.as_bytes()))
        });
        sorted
    }

    fn make_group_id(kind: SkillDedupeGroupKind, name: &str, entity_ids: &[String]) -> String {
        let payload = format!(
            "skill-group|{}|{}|{}",
            kind.as_str(),
            name,
            entity_ids.join(",")
        );
        sha256_hex(payload.as_bytes())
    }
}
