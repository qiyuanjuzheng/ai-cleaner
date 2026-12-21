use std::collections::{HashMap, HashSet};

use crate::models::{CleanableItem, CleanupRecommendation, ScanCategory};
use crate::utilities::CoreTextCompare;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SafeBucketSummary {
    pub category: ScanCategory,
    pub item_count: usize,
    pub total_bytes: i64,
    pub client_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SelectionToggle {
    Blocked,
    Select,
    Deselect,
    ConfirmRisk,
}

/// 扫描条目选择状态运算（1:1 port of Swift `ScanItemSelection`）
pub struct ScanItemSelection;

impl ScanItemSelection {
    pub const SAFE_BUCKET_DISPLAY_ORDER: [ScanCategory; 6] = [
        ScanCategory::Cache,
        ScanCategory::Logs,
        ScanCategory::Temporary,
        ScanCategory::Custom,
        ScanCategory::Sessions,
        ScanCategory::ProtectedData,
    ];

    pub fn toggle(item: &CleanableItem, is_selected: bool) -> SelectionToggle {
        if item.hard_protection_reason.is_some() {
            return SelectionToggle::Blocked;
        }
        if is_selected {
            return SelectionToggle::Deselect;
        }
        if item.is_cleanable() {
            SelectionToggle::Select
        } else {
            SelectionToggle::ConfirmRisk
        }
    }

    pub fn selecting(
        items: &[CleanableItem],
        selected_ids: &HashSet<String>,
        recommendation: Option<CleanupRecommendation>,
    ) -> HashSet<String> {
        let mut next = selected_ids.clone();
        for item in items {
            if item.is_bulk_selectable()
                && recommendation.is_none_or(|r| item.recommendation == r)
            {
                next.insert(item.id.clone());
            }
        }
        next
    }

    pub fn deselecting(
        items: &[CleanableItem],
        selected_ids: &HashSet<String>,
        recommendation: Option<CleanupRecommendation>,
    ) -> HashSet<String> {
        let mut next = selected_ids.clone();
        for item in items {
            if recommendation.is_none_or(|r| item.recommendation == r) {
                next.remove(&item.id);
            }
        }
        next
    }

    pub fn inverting(items: &[CleanableItem], selected_ids: &HashSet<String>) -> HashSet<String> {
        let mut next = selected_ids.clone();
        for item in items {
            if !item.is_bulk_selectable() {
                continue;
            }
            if !next.remove(&item.id) {
                next.insert(item.id.clone());
            }
        }
        next
    }

    pub fn fully_selected_sections(
        items: &[CleanableItem],
        selected_ids: &HashSet<String>,
    ) -> HashSet<CleanupRecommendation> {
        if selected_ids.is_empty() {
            return HashSet::new();
        }
        let mut seen = HashSet::new();
        let mut incomplete = HashSet::new();
        for item in items {
            if !item.is_bulk_selectable() {
                continue;
            }
            seen.insert(item.recommendation);
            if !selected_ids.contains(&item.id) {
                incomplete.insert(item.recommendation);
            }
        }
        seen.difference(&incomplete).copied().collect()
    }

    pub fn is_safe_one_click_eligible(item: &CleanableItem) -> bool {
        item.recommendation == CleanupRecommendation::Recommended
            && item.is_bulk_selectable()
            && item.hard_protection_reason.is_none()
    }

    pub fn safe_buckets(items: &[CleanableItem]) -> Vec<SafeBucketSummary> {
        let mut by_category: HashMap<ScanCategory, (usize, i64, HashMap<&str, i64>)> =
            HashMap::new();
        for item in items {
            if !Self::is_safe_one_click_eligible(item) {
                continue;
            }
            let entry = by_category
                .entry(item.category)
                .or_insert_with(|| (0, 0, HashMap::new()));
            entry.0 += 1;
            entry.1 += item.size_bytes;
            *entry.2.entry(item.client_id.as_str()).or_insert(0) += item.size_bytes;
        }

        Self::SAFE_BUCKET_DISPLAY_ORDER
            .into_iter()
            .filter_map(|category| {
                let (count, bytes, client_bytes) = by_category.remove(&category)?;
                if count == 0 {
                    return None;
                }
                let mut clients: Vec<(&str, i64)> = client_bytes.into_iter().collect();
                clients.sort_by(|lhs, rhs| rhs.1.cmp(&lhs.1).then_with(|| lhs.0.cmp(rhs.0)));
                Some(SafeBucketSummary {
                    category,
                    item_count: count,
                    total_bytes: bytes,
                    client_ids: clients.into_iter().map(|(id, _)| id.to_string()).collect(),
                })
            })
            .collect()
    }

    pub fn preserved_session_count(items: &[CleanableItem]) -> usize {
        items
            .iter()
            .filter(|i| i.category == ScanCategory::Sessions && !Self::is_safe_one_click_eligible(i))
            .count()
    }

    pub fn selecting_safe_buckets(
        items: &[CleanableItem],
        categories: &HashSet<ScanCategory>,
    ) -> HashSet<String> {
        if categories.is_empty() {
            return HashSet::new();
        }
        items
            .iter()
            .filter(|i| Self::is_safe_one_click_eligible(i) && categories.contains(&i.category))
            .map(|i| i.id.clone())
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupSelectionClientGroup {
    pub id: String,
    pub client_name: String,
    pub items: Vec<CleanableItem>,
    pub total_bytes: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanupSelectionSummary {
    pub items: Vec<CleanableItem>,
    pub total_bytes: i64,
    pub risk_items: Vec<CleanableItem>,
    pub risk_bytes: i64,
    pub has_review_suggested: bool,
    pub client_groups: Vec<CleanupSelectionClientGroup>,
}

impl CleanupSelectionSummary {
    pub fn new(
        selected_ids: &HashSet<String>,
        items_by_id: &HashMap<String, CleanableItem>,
    ) -> Self {
        let mut resolved: Vec<CleanableItem> = selected_ids
            .iter()
            .filter_map(|id| items_by_id.get(id))
            .filter(|item| item.hard_protection_reason.is_none())
            .cloned()
            .collect();

        resolved.sort_by(|lhs, rhs| {
            let lhs_risk = !lhs.is_cleanable();
            let rhs_risk = !rhs.is_cleanable();
            rhs_risk
                .cmp(&lhs_risk)
                .then_with(|| CoreTextCompare::case_insensitive_cmp(&lhs.client_name, &rhs.client_name))
                .then_with(|| rhs.size_bytes.cmp(&lhs.size_bytes))
                .then_with(|| lhs.id.cmp(&rhs.id))
        });

        let mut total_bytes: i64 = 0;
        let mut risk_items: Vec<CleanableItem> = Vec::new();
        let mut risk_bytes: i64 = 0;
        let mut has_review_suggested = false;
        let mut by_client: HashMap<String, (String, Vec<CleanableItem>, i64)> = HashMap::new();

        for item in &resolved {
            total_bytes += item.size_bytes;
            if !item.is_cleanable() {
                risk_items.push(item.clone());
                risk_bytes += item.size_bytes;
            }
            if item.recommendation == CleanupRecommendation::ReviewSuggested {
                has_review_suggested = true;
            }
            let entry = by_client
                .entry(item.client_id.clone())
                .or_insert_with(|| (item.client_name.clone(), Vec::new(), 0));
            entry.1.push(item.clone());
            entry.2 += item.size_bytes;
        }

        let mut client_groups: Vec<CleanupSelectionClientGroup> = by_client
            .into_iter()
            .map(|(id, (client_name, items, total_bytes))| CleanupSelectionClientGroup {
                id,
                client_name,
                items,
                total_bytes,
            })
            .collect();
        client_groups.sort_by(|lhs, rhs| {
            rhs.total_bytes
                .cmp(&lhs.total_bytes)
                .then_with(|| lhs.id.cmp(&rhs.id))
        });

        Self {
            items: resolved,
            total_bytes,
            risk_items,
            risk_bytes,
            has_review_suggested,
            client_groups,
        }
    }
}
