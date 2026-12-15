use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::models::{CleanableItem, CleanupRecommendation, TrashedItemRecord};
use crate::platform::{FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformPath};
use crate::rules::{AIClientProfile, ProfileKind};
use crate::safety::SafetyGuard;
use crate::scan::project::{ProjectLocationMatcher, ProjectSessionCatalog, ProjectSpaceIndex};
use crate::storage::{ExcludedItemMatcher, ExcludedItemRecord};
use crate::utilities::CoreTextCompare;

/// 单个 AI 客户端（或系统临时目录分组）的扫描汇总结果（1:1 port of Swift `ClientScanSummary`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientScanSummary {
    pub profile: AIClientProfile,
    /// 允许清理的条目（「建议清理」+「按需清理」）
    pub items: Vec<CleanableItem>,
    /// 透明展示的「不建议清理」条目，包括硬保护和可手动覆盖的条目。
    pub protected_items: Vec<CleanableItem>,
    pub skipped_protected_count: usize,

    pub total_size_bytes: i64,
    pub recommended_size_bytes: i64,
    pub review_suggested_size_bytes: i64,
    pub protected_size_bytes: i64,
    pub total_disk_footprint_bytes: i64,
    pub recommended_item_count: usize,
    pub review_suggested_item_count: usize,
}

impl ClientScanSummary {
    pub fn new(
        profile: AIClientProfile,
        items: Vec<CleanableItem>,
        protected_items: Vec<CleanableItem>,
        skipped_protected_count: usize,
    ) -> Self {
        let mut rec_bytes: i64 = 0;
        let mut rev_bytes: i64 = 0;
        let mut rec_count: usize = 0;
        let mut rev_count: usize = 0;
        for item in &items {
            if item.recommendation == CleanupRecommendation::Recommended {
                rec_bytes = rec_bytes.saturating_add(item.size_bytes);
                rec_count += 1;
            } else {
                rev_bytes = rev_bytes.saturating_add(item.size_bytes);
                rev_count += 1;
            }
        }
        let pro_bytes: i64 = protected_items
            .iter()
            .fold(0i64, |acc, i| acc.saturating_add(i.size_bytes));
        let total = rec_bytes.saturating_add(rev_bytes);

        Self {
            profile,
            items,
            protected_items,
            skipped_protected_count,
            total_size_bytes: total,
            recommended_size_bytes: rec_bytes,
            review_suggested_size_bytes: rev_bytes,
            protected_size_bytes: pro_bytes,
            total_disk_footprint_bytes: total.saturating_add(pro_bytes),
            recommended_item_count: rec_count,
            review_suggested_item_count: rev_count,
        }
    }

    pub fn id(&self) -> &str {
        &self.profile.id
    }

    pub fn item_count(&self) -> usize {
        self.items.len()
    }

    pub fn protected_item_count(&self) -> usize {
        self.protected_items.len()
    }

    pub fn all_displayed_items(&self) -> impl Iterator<Item = &CleanableItem> {
        self.items.iter().chain(self.protected_items.iter())
    }
}

/// 一次全量扫描的汇总报告（1:1 port of Swift `ScanReport`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanReport {
    pub scanned_at: FileTimestamp,
    pub client_summaries: Vec<ClientScanSummary>,
    pub project_items: Vec<CleanableItem>,
    pub project_space_index: ProjectSpaceIndex,
    pub total_built_in_profiles_count: usize,
    pub detected_built_in_clients_count: usize,
    pub skipped_protected_count: usize,

    pub total_size_bytes: i64,
    pub recommended_size_bytes: i64,
    pub review_suggested_size_bytes: i64,
    pub protected_size_bytes: i64,
    pub total_disk_footprint_bytes: i64,
    pub total_item_count: usize,
    pub total_recommended_count: usize,
    pub total_review_suggested_count: usize,
    pub total_protected_item_count: usize,
}

impl ScanReport {
    pub fn new(
        scanned_at: FileTimestamp,
        client_summaries: Vec<ClientScanSummary>,
        total_built_in_profiles_count: usize,
        detected_built_in_clients_count: usize,
        skipped_protected_count: usize,
        project_items: Option<Vec<CleanableItem>>,
    ) -> Self {
        let project_items = project_items.unwrap_or_else(|| {
            client_summaries
                .iter()
                .flat_map(ClientScanSummary::all_displayed_items)
                .filter(|item| {
                    item.category == crate::models::ScanCategory::Sessions || item.is_session_artifact
                })
                .cloned()
                .collect()
        });

        let mut total_bytes: i64 = 0;
        let mut rec_bytes: i64 = 0;
        let mut rev_bytes: i64 = 0;
        let mut pro_bytes: i64 = 0;
        let mut item_count: usize = 0;
        let mut rec_count: usize = 0;
        let mut rev_count: usize = 0;
        let mut pro_count: usize = 0;

        for summary in &client_summaries {
            total_bytes = total_bytes.saturating_add(summary.total_size_bytes);
            rec_bytes = rec_bytes.saturating_add(summary.recommended_size_bytes);
            rev_bytes = rev_bytes.saturating_add(summary.review_suggested_size_bytes);
            pro_bytes = pro_bytes.saturating_add(summary.protected_size_bytes);
            item_count += summary.item_count();
            rec_count += summary.recommended_item_count;
            rev_count += summary.review_suggested_item_count;
            pro_count += summary.protected_item_count();
        }

        Self {
            scanned_at,
            client_summaries,
            project_items,
            project_space_index: ProjectSpaceIndex::empty(),
            total_built_in_profiles_count,
            detected_built_in_clients_count,
            skipped_protected_count,
            total_size_bytes: total_bytes,
            recommended_size_bytes: rec_bytes,
            review_suggested_size_bytes: rev_bytes,
            protected_size_bytes: pro_bytes,
            total_disk_footprint_bytes: total_bytes.saturating_add(pro_bytes),
            total_item_count: item_count,
            total_recommended_count: rec_count,
            total_review_suggested_count: rev_count,
            total_protected_item_count: pro_count,
        }
    }

    pub fn with_project_space_index(mut self, project_space_index: ProjectSpaceIndex) -> Self {
        self.project_space_index = project_space_index;
        self
    }

    pub fn all_items(&self) -> Vec<CleanableItem> {
        self.client_summaries
            .iter()
            .flat_map(|s| s.items.iter().cloned())
            .collect()
    }

    pub fn all_protected_items(&self) -> Vec<CleanableItem> {
        self.client_summaries
            .iter()
            .flat_map(|s| s.protected_items.iter().cloned())
            .collect()
    }

    pub fn all_displayed_items(&self) -> Vec<CleanableItem> {
        self.client_summaries
            .iter()
            .flat_map(|s| s.all_displayed_items().cloned())
            .collect()
    }

    pub fn filtering_excluding(&self, matcher: &ExcludedItemMatcher) -> Self {
        if matcher.is_empty() {
            return self.clone();
        }
        self.rebuilding(None, |item| !matcher.blocks_cleanup(&item.path, item.is_directory))
    }

    pub fn filtering_excluded_records(
        &self,
        excluded_items: &[ExcludedItemRecord],
        catalog: Option<&ProjectSessionCatalog>,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Self {
        let paths = ExcludedItemMatcher::from_records(
            excluded_items,
            platform.map(|p| p.paths_are_case_insensitive()),
        );
        let mut clients_by_workspace: HashMap<String, HashSet<String>> = HashMap::new();
        for record in excluded_items {
            if record.is_project == Some(true) {
                clients_by_workspace
                    .entry(record.normalized_path.clone())
                    .or_default()
                    .insert(record.client_id.clone());
            }
        }
        if clients_by_workspace.is_empty() {
            return self.filtering_excluding(&paths);
        }

        let owned_catalog;
        let catalog_ref = match catalog {
            Some(c) => c,
            None => {
                owned_catalog = ProjectSessionCatalog::from_items(&self.project_items);
                &owned_catalog
            }
        };

        let mut sessions: Vec<&CleanableItem> = Vec::new();
        for project in &catalog_ref.projects {
            if let Some(ws) = project.id.workspace_path() {
                if let Some(client_ids) = clients_by_workspace.get(ws) {
                    for session in &project.sessions {
                        if client_ids.contains(&session.client_id) {
                            sessions.push(session);
                        }
                    }
                }
            }
        }
        if sessions.is_empty() {
            return self.filtering_excluding(&paths);
        }

        let excluded_ids: HashSet<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
        let session_paths: Vec<std::path::PathBuf> =
            sessions.iter().map(|s| s.path.clone()).collect();
        let locations = ProjectLocationMatcher::new(&session_paths, platform, &[], HashSet::new());

        self.rebuilding(None, |item| {
            !excluded_ids.contains(item.id.as_str())
                && !paths.blocks_cleanup(&item.path, item.is_directory)
                && !(item.is_directory && locations.contains_at_or_below(&item.path, platform))
        })
    }

    pub fn applying_project_protection(
        &self,
        protection: &ProjectLocationMatcher,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Self {
        let summaries: Vec<ClientScanSummary> = self
            .client_summaries
            .iter()
            .map(|summary| {
                let mut cleanable = Vec::new();
                let mut locked: Vec<CleanableItem> = summary
                    .protected_items
                    .iter()
                    .map(|item| {
                        if protection.blocks(item, platform) {
                            item.applying_project_protection()
                        } else {
                            item.clone()
                        }
                    })
                    .collect();
                for item in &summary.items {
                    if protection.blocks(item, platform) {
                        locked.push(item.applying_project_protection());
                    } else {
                        cleanable.push(item.clone());
                    }
                }
                ClientScanSummary::new(
                    summary.profile.clone(),
                    cleanable,
                    locked,
                    summary.skipped_protected_count,
                )
            })
            .collect();

        Self::new(
            self.scanned_at,
            summaries,
            self.total_built_in_profiles_count,
            self.detected_built_in_clients_count,
            self.skipped_protected_count,
            Some(self.project_items.clone()),
        )
        .with_project_space_index(self.project_space_index.clone())
    }

    pub fn removing_trashed_items(&self, trashed_items: &[CleanableItem]) -> Self {
        if trashed_items.is_empty() {
            return self.clone();
        }
        let matcher = TrashedItemMatcher::new(trashed_items);
        let mut cache = HashMap::new();
        let remaining_project_items: Vec<CleanableItem> = self
            .project_items
            .iter()
            .filter(|item| !matcher.matches(item, &mut cache))
            .cloned()
            .collect();
        self.rebuilding(Some(remaining_project_items), |item| {
            !matcher.matches(item, &mut cache)
        })
    }

    pub fn removing_trashed_records(&self, records: &[TrashedItemRecord]) -> Self {
        let items: Vec<CleanableItem> = records.iter().map(|r| r.item.clone()).collect();
        self.removing_trashed_items(&items)
    }

    pub fn rebuilding<F>(
        &self,
        remaining_project_items: Option<Vec<CleanableItem>>,
        mut should_keep: F,
    ) -> Self
    where
        F: FnMut(&CleanableItem) -> bool,
    {
        let mut built_in: Vec<ClientScanSummary> = Vec::new();
        let mut temp_groups: Vec<ClientScanSummary> = Vec::new();

        for summary in &self.client_summaries {
            let filtered_items: Vec<CleanableItem> = summary
                .items
                .iter()
                .filter(|i| should_keep(i))
                .cloned()
                .collect();
            let filtered_protected: Vec<CleanableItem> = summary
                .protected_items
                .iter()
                .filter(|i| should_keep(i))
                .cloned()
                .collect();
            if filtered_items.is_empty() && filtered_protected.is_empty() {
                continue;
            }
            let rebuilt = ClientScanSummary::new(
                summary.profile.clone(),
                filtered_items,
                filtered_protected,
                summary.skipped_protected_count,
            );
            match summary.profile.kind {
                ProfileKind::OtherAITemp
                | ProfileKind::UnattributedTemp
                | ProfileKind::GenericWorktrees => temp_groups.push(rebuilt),
                ProfileKind::BuiltInClient => built_in.push(rebuilt),
            }
        }

        built_in.sort_by(Self::compare_built_in_summaries);
        temp_groups.sort_by(Self::compare_temp_summaries);
        let detected = built_in.len();
        built_in.extend(temp_groups);

        Self::new(
            self.scanned_at,
            built_in,
            self.total_built_in_profiles_count,
            detected,
            self.skipped_protected_count,
            remaining_project_items.or_else(|| Some(self.project_items.clone())),
        )
        .with_project_space_index(self.project_space_index.clone())
    }

    pub fn compare_built_in_summaries(
        lhs: &ClientScanSummary,
        rhs: &ClientScanSummary,
    ) -> Ordering {
        rhs.total_size_bytes
            .cmp(&lhs.total_size_bytes)
            .then_with(|| rhs.protected_size_bytes.cmp(&lhs.protected_size_bytes))
            .then_with(|| CoreTextCompare::case_insensitive_cmp(&lhs.profile.name, &rhs.profile.name))
    }

    pub fn compare_temp_summaries(lhs: &ClientScanSummary, rhs: &ClientScanSummary) -> Ordering {
        let rank = |kind: ProfileKind| -> u8 {
            match kind {
                ProfileKind::OtherAITemp => 0,
                ProfileKind::UnattributedTemp => 1,
                _ => 2,
            }
        };
        rank(lhs.profile.kind)
            .cmp(&rank(rhs.profile.kind))
            .then_with(|| CoreTextCompare::case_insensitive_cmp(&lhs.profile.name, &rhs.profile.name))
    }
}

/// 基于条目 ID 与规范化路径（含目录子树边界）的已清理条目匹配器（1:1 port of Swift `TrashedItemMatcher`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrashedItemMatcher {
    trashed_ids: HashSet<String>,
    exact_paths: HashSet<String>,
}

impl TrashedItemMatcher {
    pub fn new(items: &[CleanableItem]) -> Self {
        let mut ids = HashSet::new();
        let mut exact = HashSet::new();
        let mut cache = HashMap::new();
        let host = HostPlatformAdapter::new();

        for item in items {
            ids.insert(item.id.clone());
            for variant in Self::path_variants(&item.path, &host, &mut cache) {
                exact.insert(variant);
            }
        }
        Self {
            trashed_ids: ids,
            exact_paths: exact,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.trashed_ids.is_empty() && self.exact_paths.is_empty()
    }

    pub fn matches(
        &self,
        item: &CleanableItem,
        resolved_dir_cache: &mut HashMap<String, String>,
    ) -> bool {
        if self.is_empty() {
            return false;
        }
        if self.trashed_ids.contains(&item.id) {
            return true;
        }
        self.matches_path(&item.path, resolved_dir_cache)
    }

    pub fn matches_path(
        &self,
        path: &Path,
        resolved_dir_cache: &mut HashMap<String, String>,
    ) -> bool {
        if self.exact_paths.is_empty() {
            return false;
        }
        let host = HostPlatformAdapter::new();
        for variant in Self::path_variants(path, &host, resolved_dir_cache) {
            if self.matches_normalized(&variant) {
                return true;
            }
        }
        false
    }

    fn matches_normalized(&self, candidate: &str) -> bool {
        if self.exact_paths.contains(candidate) {
            return true;
        }
        let mut matched = false;
        PlatformPath::for_each_ancestor(candidate, |anc| {
            if self.exact_paths.contains(anc) {
                matched = true;
            }
        });
        matched
    }

    fn path_variants(
        path: &Path,
        platform: &dyn PlatformAdapter,
        cache: &mut HashMap<String, String>,
    ) -> Vec<String> {
        let raw_normalized = PlatformPath::normalize_path(path);
        let temp_normalized =
            PlatformPath::normalize_path(&SafetyGuard::normalize_temp_path(path, platform));
        let ancestor_resolved = Self::resolve_existing_ancestor_path(&temp_normalized, cache);

        let mut variants = vec![raw_normalized];
        if !variants.contains(&temp_normalized) {
            variants.push(temp_normalized);
        }
        if !variants.contains(&ancestor_resolved) {
            variants.push(ancestor_resolved);
        }
        variants
    }

    fn resolve_existing_ancestor_path(
        normalized_path: &str,
        cache: &mut HashMap<String, String>,
    ) -> String {
        if normalized_path.is_empty() || PlatformPath::is_root(normalized_path) {
            return normalized_path.to_string();
        }
        let Some(parent_path) = PlatformPath::parent(normalized_path) else {
            return normalized_path.to_string();
        };
        let leaf = PlatformPath::last_path_component(normalized_path);
        let resolved_parent = Self::resolve_existing_directory_path(&parent_path, cache);
        if resolved_parent.ends_with('/') {
            format!("{resolved_parent}{leaf}")
        } else {
            format!("{resolved_parent}/{leaf}")
        }
    }

    fn resolve_existing_directory_path(
        dir_path: &str,
        cache: &mut HashMap<String, String>,
    ) -> String {
        if let Some(cached) = cache.get(dir_path) {
            return cached.clone();
        }
        if dir_path.is_empty() || PlatformPath::is_root(dir_path) {
            cache.insert(dir_path.to_string(), dir_path.to_string());
            return dir_path.to_string();
        }

        let mut current = dir_path.to_string();
        let mut missing: Vec<String> = Vec::new();

        while !PlatformPath::is_root(&current) {
            if let Some(cached) = cache.get(&current) {
                let mut resolved = cached.clone();
                for comp in missing.iter().rev() {
                    if resolved.ends_with('/') {
                        resolved.push_str(comp);
                    } else {
                        resolved.push('/');
                        resolved.push_str(comp);
                    }
                }
                cache.insert(dir_path.to_string(), resolved.clone());
                return resolved;
            }
            let cur_path = PlatformPath::to_path_buf(&current);
            if cur_path.exists() {
                let resolved_existing =
                    PlatformPath::normalize_path(&PlatformPath::resolve_symlinks_fallback(&cur_path));
                cache.insert(current.clone(), resolved_existing.clone());
                let mut resolved = resolved_existing;
                for comp in missing.iter().rev() {
                    if resolved.ends_with('/') {
                        resolved.push_str(comp);
                    } else {
                        resolved.push('/');
                        resolved.push_str(comp);
                    }
                }
                cache.insert(dir_path.to_string(), resolved.clone());
                return resolved;
            }
            missing.push(PlatformPath::last_path_component(&current));
            let Some(next) = PlatformPath::parent(&current) else {
                break;
            };
            if next == current {
                break;
            }
            current = next;
        }

        cache.insert(dir_path.to_string(), dir_path.to_string());
        dir_path.to_string()
    }
}
