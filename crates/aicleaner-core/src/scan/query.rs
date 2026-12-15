use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::models::{CleanableItem, CleanupRecommendation, ScanCategory};
use crate::platform::{FileTimestamp, PlatformPath};
use crate::scan::project::{ProjectSessionCatalog, SessionProjectID};
use crate::utilities::CoreTextCompare;

pub const REPO_WORKTREE_BADGE_KEY: &str = "repoWorktree";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanItemAge {
    #[default]
    All,
    OlderThan7Days,
    OlderThan30Days,
    OlderThan90Days,
}

impl ScanItemAge {
    pub const fn cutoff_timestamp(self, now: FileTimestamp) -> Option<FileTimestamp> {
        let days = match self {
            Self::All => return None,
            Self::OlderThan7Days => 7,
            Self::OlderThan30Days => 30,
            Self::OlderThan90Days => 90,
        };
        Some(now.adding_secs(-days * 86_400))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum ScanItemSort {
    #[default]
    #[serde(rename = "sizeDesc")]
    SizeDescending,
    #[serde(rename = "sizeAsc")]
    SizeAscending,
    #[serde(rename = "modifiedDesc")]
    ModifiedDescending,
    #[serde(rename = "modifiedAsc")]
    ModifiedAscending,
    #[serde(rename = "nameAsc")]
    NameAscending,
}

impl ScanItemSort {
    pub fn sort_items(self, items: &[CleanableItem]) -> Vec<CleanableItem> {
        let mut sorted = items.to_vec();
        match self {
            Self::SizeDescending => sorted.sort_by(|lhs, rhs| {
                rhs.size_bytes
                    .cmp(&lhs.size_bytes)
                    .then_with(|| rhs.modified_at.cmp(&lhs.modified_at))
            }),
            Self::SizeAscending => sorted.sort_by(|lhs, rhs| {
                lhs.size_bytes
                    .cmp(&rhs.size_bytes)
                    .then_with(|| lhs.modified_at.cmp(&rhs.modified_at))
            }),
            Self::ModifiedDescending => sorted.sort_by(|lhs, rhs| {
                rhs.modified_at
                    .cmp(&lhs.modified_at)
                    .then_with(|| rhs.size_bytes.cmp(&lhs.size_bytes))
            }),
            Self::ModifiedAscending => sorted.sort_by(|lhs, rhs| {
                lhs.modified_at
                    .cmp(&rhs.modified_at)
                    .then_with(|| rhs.size_bytes.cmp(&lhs.size_bytes))
            }),
            Self::NameAscending => {
                let mut keyed: Vec<(usize, String)> = items
                    .iter()
                    .enumerate()
                    .map(|(idx, item)| (idx, item.preferred_display_title()))
                    .collect();
                keyed.sort_by(|(_, a), (_, b)| CoreTextCompare::natural_cmp(a, b));
                return keyed.into_iter().map(|(idx, _)| items[idx].clone()).collect();
            }
        }
        sorted
    }
}

/// 扫描条目过滤器（1:1 port of Swift `ScanItemFilter`）
#[derive(Debug, Clone, Default)]
pub struct ScanItemFilter {
    pub search: String,
    pub category: Option<ScanCategory>,
    pub recommendation: Option<CleanupRecommendation>,
    pub age: ScanItemAge,
    pub matching_rule_ids: HashSet<String>,
    pub matching_client_ids: HashSet<String>,
    pub matching_categories: HashSet<ScanCategory>,
    pub matching_recommendations: HashSet<CleanupRecommendation>,
    pub match_recently_modified: bool,
}

impl ScanItemFilter {
    pub fn with_search(mut self, raw: &str) -> Self {
        self.search = raw.trim().to_lowercase();
        self
    }

    pub fn apply<'a>(
        &self,
        items: &[CleanableItem],
        now: FileTimestamp,
        search_index: Option<&'a dyn Fn(&str) -> Option<&'a str>>,
    ) -> Vec<CleanableItem> {
        self.apply_with_modification_date(
            items,
            now,
            |item| item.is_cleanable().then_some(item.modified_at),
            search_index,
        )
    }

    pub fn apply_with_modification_date<'a, F>(
        &self,
        items: &[CleanableItem],
        now: FileTimestamp,
        modification_date: F,
        search_index: Option<&'a dyn Fn(&str) -> Option<&'a str>>,
    ) -> Vec<CleanableItem>
    where
        F: Fn(&CleanableItem) -> Option<FileTimestamp>,
    {
        let search = self.search.trim().to_lowercase();
        let cutoff = self.age.cutoff_timestamp(now);
        if search.is_empty()
            && self.category.is_none()
            && self.recommendation.is_none()
            && cutoff.is_none()
        {
            return items.to_vec();
        }

        items
            .iter()
            .filter(|item| {
                if let Some(rec) = self.recommendation {
                    if item.recommendation != rec {
                        return false;
                    }
                }
                if let Some(cat) = self.category {
                    if item.category != cat {
                        return false;
                    }
                }
                if let Some(cutoff_ts) = cutoff {
                    let Some(mod_date) = modification_date(item) else {
                        return false;
                    };
                    if mod_date >= cutoff_ts {
                        return false;
                    }
                }
                if search.is_empty() {
                    return true;
                }
                let matched_text = match search_index.and_then(|f| f(&item.id)) {
                    Some(indexed) => indexed.contains(&search),
                    None => Self::searchable_text(item).contains(&search),
                };
                if matched_text {
                    return true;
                }
                if self.matching_rule_ids.contains(&item.rule_id) {
                    return true;
                }
                if self.matching_client_ids.contains(&item.client_id) {
                    return true;
                }
                if self.matching_categories.contains(&item.category) {
                    return true;
                }
                if self.matching_recommendations.contains(&item.recommendation) {
                    return true;
                }
                if self.match_recently_modified && item.is_recently_modified {
                    return true;
                }
                false
            })
            .cloned()
            .collect()
    }

    pub fn searchable_text(item: &CleanableItem) -> String {
        let mut fields: Vec<String> = Vec::with_capacity(13);
        fields.push(item.preferred_display_title());
        if let Some(ref s) = item.session_title {
            fields.push(s.clone());
        }
        if let Some(ref p) = item.session_project_name {
            fields.push(p.clone());
        }
        fields.push(item.display_name.clone());
        fields.push(item.file_name.clone());
        fields.push(PlatformPath::normalize_path(&item.path));
        fields.push(item.client_name.clone());
        fields.push(item.category.display_name().to_string());
        fields.push(item.recommendation.display_name().to_string());
        fields.push(item.safety_note.clone());
        if let Some(ref badge) = item.source_badge {
            fields.push(badge.clone());
        }
        if item.is_recently_modified {
            fields.push("近期修改".to_string());
        }
        if item.source_badge_key.as_deref() == Some(REPO_WORKTREE_BADGE_KEY) {
            fields.push("repo worktree".to_string());
        }
        fields.join("\u{1F}").to_lowercase()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanItemBucketSection {
    pub recommendation: CleanupRecommendation,
    pub items: Vec<CleanableItem>,
    pub total_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanItemBuckets {
    pub sections: Vec<ScanItemBucketSection>,
    pub bulk_selectable: Vec<CleanableItem>,
    pub maximum_bytes: i64,
}

impl ScanItemBuckets {
    pub fn from_items(items: &[CleanableItem]) -> Self {
        let mut buckets: HashMap<CleanupRecommendation, (Vec<CleanableItem>, i64)> = HashMap::new();
        let mut bulk_selectable = Vec::with_capacity(items.len());
        let mut maximum_bytes: i64 = 0;

        for item in items {
            maximum_bytes = maximum_bytes.max(item.size_bytes);
            if item.is_bulk_selectable() {
                bulk_selectable.push(item.clone());
            }
            let entry = buckets.entry(item.recommendation).or_insert_with(|| (Vec::new(), 0));
            entry.0.push(item.clone());
            entry.1 += item.size_bytes;
        }

        let order = [
            CleanupRecommendation::Recommended,
            CleanupRecommendation::ReviewSuggested,
            CleanupRecommendation::NotRecommended,
        ];
        let sections = order
            .into_iter()
            .filter_map(|rec| {
                let (bucket_items, total_bytes) = buckets.remove(&rec)?;
                Some(ScanItemBucketSection {
                    recommendation: rec,
                    items: bucket_items,
                    total_bytes,
                })
            })
            .collect();

        Self {
            sections,
            bulk_selectable,
            maximum_bytes,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanItemGroupBy {
    #[default]
    Recommendation,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanItemProjectBucketSection {
    pub project: SessionProjectID,
    pub items: Vec<CleanableItem>,
    pub total_bytes: i64,
    pub bulk_selectable_count: usize,
    pub individual_only_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanItemProjectBuckets {
    pub sections: Vec<ScanItemProjectBucketSection>,
}

impl ScanItemProjectBuckets {
    /// Groups items by resolved project identity in order of first appearance under the current sort,
    /// placing `Unidentified` last while preserving each item's relative order within its project group.
    pub fn from_items(items: &[CleanableItem], catalog: &ProjectSessionCatalog) -> Self {
        let mut order: Vec<SessionProjectID> = Vec::new();
        let mut groups: HashMap<SessionProjectID, (Vec<CleanableItem>, i64, usize, usize)> =
            HashMap::new();

        for item in items {
            let project = catalog.project_id_for(item);
            if project != SessionProjectID::Unidentified && !groups.contains_key(&project) {
                order.push(project.clone());
            }
            let entry = groups
                .entry(project)
                .or_insert_with(|| (Vec::new(), 0, 0, 0));
            entry.0.push(item.clone());
            entry.1 += item.size_bytes;
            if item.is_bulk_selectable() {
                entry.2 += 1;
            } else if item.is_cleanable() && item.requires_individual_selection {
                entry.3 += 1;
            }
        }
        if groups.contains_key(&SessionProjectID::Unidentified) {
            order.push(SessionProjectID::Unidentified);
        }

        let sections = order
            .into_iter()
            .filter_map(|project| {
                let (bucket_items, total_bytes, bulk_selectable_count, individual_only_count) =
                    groups.remove(&project)?;
                Some(ScanItemProjectBucketSection {
                    project,
                    items: bucket_items,
                    total_bytes,
                    bulk_selectable_count,
                    individual_only_count,
                })
            })
            .collect();

        Self { sections }
    }
}
