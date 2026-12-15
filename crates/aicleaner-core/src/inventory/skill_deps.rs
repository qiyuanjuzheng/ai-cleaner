use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use crate::inventory::command_probe::{CommandProbe, CommandProbeOutcome};
use crate::inventory::models::SkillEntity;
use crate::platform::PlatformAdapter;
use crate::process::ProcessLaunching;

/// 只读检查 Skill frontmatter 声明的 `metadata.requires.bins` 是否可用（1:1 port of Swift `SkillDependencyChecker`）。
/// 只回填 `deps_missing / deps_unknown`，不改 `removable`。
pub struct SkillDependencyChecker;

impl SkillDependencyChecker {
    pub fn check(
        entities: &[SkillEntity],
        requires_bins_by_entry_id: &HashMap<String, Vec<String>>,
        platform: &Arc<dyn PlatformAdapter>,
        launcher: &Arc<dyn ProcessLaunching>,
        budget: Duration,
    ) -> Vec<SkillEntity> {
        let all_bins: HashSet<String> = requires_bins_by_entry_id
            .values()
            .flat_map(|v| v.iter().cloned())
            .collect();
        if all_bins.is_empty() {
            return entities.to_vec();
        }
        let outcomes = CommandProbe::probe_all(&all_bins, platform, launcher, budget);

        entities
            .iter()
            .map(|entity| {
                let Some(bins) = requires_bins_by_entry_id.get(&entity.entry_id) else {
                    return entity.clone();
                };
                if bins.is_empty() {
                    return entity.clone();
                }
                let mut missing = Vec::new();
                let mut unknown = Vec::new();
                for bin in bins {
                    match outcomes.get(bin) {
                        Some(CommandProbeOutcome::NotFound) => missing.push(bin.clone()),
                        Some(CommandProbeOutcome::Found | CommandProbeOutcome::FoundOutsidePath) => {}
                        Some(CommandProbeOutcome::Unavailable) | None => unknown.push(bin.clone()),
                    }
                }
                let mut next = entity.clone();
                next.deps_missing = missing;
                next.deps_unknown = unknown;
                next
            })
            .collect()
    }
}
