use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::models::{
    CleanableItem, CleanupFailure, CleanupResult, LocalizedMessage, LocalizedParam,
    RuleSafetyProfile, SessionGuardSummary, TrashedItemRecord,
};
use crate::platform::{
    FileKind, FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformPath, TrashError,
    TrashOutcome,
};
use crate::safety::guard::SafetyGuard;
use crate::safety::snapshot::FileCleanupSnapshot;

/// 抽象「移入系统回收站」动作：生产环境固定由各平台 `PlatformAdapter::move_to_trash` 实现，
/// 单元测试可注入隔离替身以验证完整清理链路。任何实现都绝不允许降级为永久删除。
pub trait TrashPerforming: Send + Sync {
    fn trash_item(&self, path: &Path) -> Result<Option<PathBuf>, TrashError>;
}

/// Platform-backed trash performer delegating directly to `PlatformAdapter::move_to_trash`.
pub struct PlatformTrashPerformer {
    platform: Arc<dyn PlatformAdapter>,
}

impl PlatformTrashPerformer {
    pub fn new(platform: Arc<dyn PlatformAdapter>) -> Self {
        Self { platform }
    }
}

impl TrashPerforming for PlatformTrashPerformer {
    fn trash_item(&self, path: &Path) -> Result<Option<PathBuf>, TrashError> {
        match self.platform.move_to_trash(path)? {
            TrashOutcome::Trashed { location } => Ok(location),
        }
    }
}

/// System trash for the current host platform.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemTrashPerformer;

impl SystemTrashPerformer {
    pub const fn new() -> Self {
        Self
    }
}

impl TrashPerforming for SystemTrashPerformer {
    fn trash_item(&self, path: &Path) -> Result<Option<PathBuf>, TrashError> {
        match HostPlatformAdapter::new().move_to_trash(path)? {
            TrashOutcome::Trashed { location } => Ok(location),
        }
    }
}

/// Pre-trash worktree check outcome used by Phase 3 `GitWorktreeService` / `RepoWorktreeScanner`.
pub enum WorktreePreTrashOutcome {
    Proceed(Box<dyn std::any::Any + Send>),
    SkipProtected {
        reason: String,
        localized: LocalizedMessage,
    },
    Failed {
        reason: String,
        localized: LocalizedMessage,
    },
}

/// Extensible hook for Phase 3 linked Git worktree pre-checks and post-trash prune/registration cleanup.
pub trait WorktreeCleanupHook: Send + Sync {
    fn pre_check_task_worktree(
        &self,
        item: &CleanableItem,
        url: &Path,
        subpath: &str,
    ) -> WorktreePreTrashOutcome;

    fn pre_check_repo_worktree(
        &self,
        item: &CleanableItem,
        url: &Path,
    ) -> WorktreePreTrashOutcome;

    fn post_trash_cleanup(
        &self,
        item: &CleanableItem,
        is_repo_worktree: bool,
        state: Box<dyn std::any::Any + Send>,
        performer: &dyn TrashPerforming,
    );
}

/// Optional cleanup configuration and Phase 2/3 collaborator hooks for `TrashCleaner::trash`.
#[derive(Default)]
pub struct TrashOptions<'a> {
    /// 默认 `false`（严格拦截任何「不建议清理」项）；
    /// 仅在用户通过双重风险提醒并显式确认覆盖后才应传入 `true`，此时仍会校验目标及其后代的硬保护规则。
    pub allow_not_recommended_override: bool,
    pub verify_project_selection: bool,
    pub scanned_snapshots: Option<&'a HashMap<String, FileCleanupSnapshot>>,
    pub project_protection_load_error: bool,
    pub project_protection_blocks: Option<&'a dyn Fn(&CleanableItem) -> bool>,
    pub would_remove_workspace: Option<&'a dyn Fn(&CleanableItem) -> bool>,
    pub excluded_load_error: bool,
    pub excluded_blocks: Option<&'a dyn Fn(&Path, bool) -> bool>,
    pub sizing_override: Option<&'a dyn Fn(&Path) -> Option<i64>>,
    pub worktree_hook: Option<&'a dyn WorktreeCleanupHook>,
}

/// 安全清理服务（1:1 port of Swift `TrashCleaner`）：
/// - 每次移入回收站前再次执行 `SafetyGuard` 深度校验；
/// - 统一通过 `TrashPerforming` 执行可恢复移除（绝不降级为永久删除）；
/// - 统计已移入回收站的大小与异常项。
pub struct TrashCleaner {
    safety_guard: SafetyGuard,
    performer: Arc<dyn TrashPerforming>,
}

impl TrashCleaner {
    pub fn new(safety_guard: SafetyGuard, performer: Option<Arc<dyn TrashPerforming>>) -> Self {
        let performer = performer.unwrap_or_else(|| {
            Arc::new(PlatformTrashPerformer::new(safety_guard.platform_arc()))
        });
        Self {
            safety_guard,
            performer,
        }
    }

    pub fn for_platform(
        platform: Arc<dyn PlatformAdapter>,
        safety_guard: Option<SafetyGuard>,
        performer: Option<Arc<dyn TrashPerforming>>,
    ) -> Self {
        let resolved_guard =
            safety_guard.unwrap_or_else(|| SafetyGuard::for_platform(Arc::clone(&platform)));
        let resolved_performer =
            performer.unwrap_or_else(|| Arc::new(PlatformTrashPerformer::new(platform)));
        Self {
            safety_guard: resolved_guard,
            performer: resolved_performer,
        }
    }

    pub fn safety_guard(&self) -> &SafetyGuard {
        &self.safety_guard
    }

    pub fn performer(&self) -> &dyn TrashPerforming {
        self.performer.as_ref()
    }

    pub fn performer_arc(&self) -> Arc<dyn TrashPerforming> {
        Arc::clone(&self.performer)
    }

    /// 将选中的条目批量安全移入系统回收站（默认严格模式）。
    pub fn trash(&self, items: &[CleanableItem]) -> CleanupResult {
        self.trash_with_options(items, TrashOptions::default())
    }

    /// 将选中的条目批量安全移入系统回收站（支持完整选项与钩子）。
    pub fn trash_with_options(
        &self,
        items: &[CleanableItem],
        options: TrashOptions<'_>,
    ) -> CleanupResult {
        let platform = self.safety_guard.platform();
        let mut trashed: Vec<TrashedItemRecord> = Vec::new();
        let mut skipped_protected: Vec<CleanupFailure> = Vec::new();
        let mut failed: Vec<CleanupFailure> = Vec::new();
        let mut trashed_bytes: i64 = 0;

        let mut guarded_active_session_names: Vec<String> = Vec::new();
        let mut overridden_active_session_names: Vec<String> = Vec::new();
        let mut running_lock_blocked_count: usize = 0;

        let mut sorted: Vec<CleanableItem> = items.to_vec();
        sorted.sort_by_key(|item| {
            PlatformPath::normalize_path(&SafetyGuard::normalize_temp_path(&item.path, platform))
                .len()
        });

        let mut trashed_normalized_paths: Vec<String> = Vec::new();

        for item in sorted {
            let fresh_url = PlatformPath::to_path_buf(&PlatformPath::normalize_path(&item.path));
            let is_repo_worktree = item.safety_profile == RuleSafetyProfile::RepoWorktree;
            let url = if is_repo_worktree {
                fresh_url
            } else {
                SafetyGuard::normalize_temp_path(&fresh_url, platform)
            };
            let normalized_path = PlatformPath::normalize_path(&url);

            if trashed_normalized_paths.iter().any(|existing| {
                PlatformPath::is_equal_or_descendant(
                    &normalized_path,
                    existing,
                    platform.paths_are_case_insensitive(),
                )
            }) {
                continue;
            }

            let is_override = !item.is_cleanable() && options.allow_not_recommended_override;
            if let Some(ref reason) = item.hard_protection_reason {
                let reason_owned = reason.clone();
                let msg = item.hard_protection_message.clone();
                skipped_protected.push(CleanupFailure::new(item, reason_owned, msg));
                continue;
            }

            if !(item.is_cleanable() || is_override) {
                let is_guarded = item.is_guarded_active_session();
                if is_guarded {
                    guarded_active_session_names.push(item.preferred_display_title());
                }
                let reason = if is_guarded {
                    "活跃会话守卫已默认拦截该目录，未确认风险覆盖前不可移入废纸篓"
                } else {
                    "该条目已标记为「不建议清理」，未确认风险覆盖前不可移入废纸篓"
                };
                let key = if is_guarded {
                    "safety.sessionGuard.guardedBlocked"
                } else {
                    "core.cleanup.notRecommendedBlocked"
                };
                skipped_protected.push(CleanupFailure::new(
                    item,
                    reason,
                    Some(LocalizedMessage::new(key)),
                ));
                continue;
            }

            let target_check = if is_override {
                self.safety_guard.validate_user_override_target(&url)
            } else {
                self.safety_guard
                    .validate_target_with_profile(&url, item.safety_profile)
            };
            if let Some(reason) = target_check.block_reason() {
                skipped_protected.push(CleanupFailure::new(
                    item,
                    reason.to_string(),
                    target_check.localized_reason().cloned(),
                ));
                continue;
            }

            // 通过 platform.identity 原子检测存在性（含悬空符号链接与重解析点，绝不穿透）
            if platform.identity(&url).is_err() {
                failed.push(CleanupFailure::new(
                    item,
                    "条目不存在或已被外部移除",
                    Some(LocalizedMessage::new("core.cleanup.missingOrRemoved")),
                ));
                continue;
            }

            // 移入前复核任务工作区是否仍被活跃进程持锁（OS 级 flock/fcntl 锁）
            let has_active_lock = item.active_lock_file_names.iter().any(|lock_file| {
                let lock_path = url.join(lock_file);
                let is_regular = platform
                    .identity(&lock_path)
                    .is_ok_and(|id| id.kind == FileKind::Regular);
                is_regular && platform.has_active_file_lock(&lock_path)
            });
            if has_active_lock {
                running_lock_blocked_count += 1;
                skipped_protected.push(CleanupFailure::new(
                    item,
                    "任务目录正在被进程使用（检测到活跃锁文件），请等待任务结束后再清理",
                    Some(LocalizedMessage::new("safety.workspace.activeTaskLock")),
                ));
                continue;
            }

            // 若条目关联 linked Git worktree，清理前复核锁定状态并预先捕获主仓库信息（无 hook 时 fail-closed）
            let mut worktree_state: Option<Box<dyn std::any::Any + Send>> = None;
            if !is_repo_worktree {
                if let Some(subpath) = item.worktree_subpath.as_deref() {
                    let Some(hook) = options.worktree_hook else {
                        skipped_protected.push(CleanupFailure::new(
                            item,
                            "无法验证 Git worktree 锁定状态，已跳过保护",
                            Some(LocalizedMessage::new("core.worktree.unverifiedBlocked")),
                        ));
                        continue;
                    };
                    match hook.pre_check_task_worktree(&item, &url, subpath) {
                        WorktreePreTrashOutcome::Proceed(state) => worktree_state = Some(state),
                        WorktreePreTrashOutcome::SkipProtected { reason, localized } => {
                            skipped_protected.push(CleanupFailure::new(
                                item,
                                reason,
                                Some(localized),
                            ));
                            continue;
                        }
                        WorktreePreTrashOutcome::Failed { reason, localized } => {
                            failed.push(CleanupFailure::new(item, reason, Some(localized)));
                            continue;
                        }
                    }
                }
            }

            let configured_size = options
                .sizing_override
                .map(|sizer| sizer(&url).unwrap_or(item.size_bytes));

            // Read live sizes during the safety walk. The scan snapshot is checked independently below.
            let mut live_bytes: Option<i64> = None;
            let safety_decision = {
                let mut observer = |identity: &crate::platform::FileIdentity, is_root: bool| {
                    if is_root {
                        live_bytes = Some(if identity.kind == FileKind::Directory {
                            0
                        } else {
                            identity.size.max(0)
                        });
                    } else if identity.kind == FileKind::Regular
                        || identity.kind.is_link_or_reparse_point()
                    {
                        live_bytes =
                            Some(live_bytes.unwrap_or(0).saturating_add(identity.size.max(0)));
                    }
                };
                let observe_ref: Option<&mut dyn FnMut(&crate::platform::FileIdentity, bool)> =
                    if configured_size.is_none() {
                        Some(&mut observer)
                    } else {
                        None
                    };
                self.safety_guard.validate_target_recursively_with_options(
                    &url,
                    is_override,
                    item.safety_profile,
                    &|| false,
                    item.temp_lock_policy.as_ref(),
                    observe_ref,
                )
            };
            if let Some(reason) = safety_decision.block_reason() {
                skipped_protected.push(CleanupFailure::new(
                    item,
                    reason.to_string(),
                    safety_decision.localized_reason().cloned(),
                ));
                continue;
            }
            let live_size = configured_size.or(live_bytes).unwrap_or(item.size_bytes);

            if options.project_protection_load_error {
                failed.push(CleanupFailure::new(
                    item,
                    "无法读取项目保护设置，请检查设置后重试",
                    Some(LocalizedMessage::new(
                        "core.cleanup.projectProtectionUnreadable",
                    )),
                ));
                continue;
            }
            if options
                .project_protection_blocks
                .is_some_and(|check| check(&item))
            {
                skipped_protected.push(CleanupFailure::new(
                    item,
                    "此条目属于受保护的项目，或包含该项目的数据",
                    Some(LocalizedMessage::new("core.projectProtected")),
                ));
                continue;
            }
            if options.verify_project_selection
                && item.safety_profile == RuleSafetyProfile::Standard
                && options
                    .would_remove_workspace
                    .is_some_and(|check| check(&item))
            {
                skipped_protected.push(CleanupFailure::new(
                    item,
                    "此条目是项目工作区，或包含项目工作区",
                    Some(LocalizedMessage::new("core.cleanup.containsWorkspace")),
                ));
                continue;
            }

            if options.excluded_load_error {
                failed.push(CleanupFailure::new(
                    item,
                    "无法读取清理排除列表，请检查设置后重试",
                    Some(LocalizedMessage::new("core.cleanup.exclusionsUnreadable")),
                ));
                continue;
            }
            if let Some(excluded_check) = options.excluded_blocks {
                let is_dir = platform
                    .identity(&url)
                    .is_ok_and(|id| id.kind == FileKind::Directory);
                if excluded_check(&url, is_dir) {
                    skipped_protected.push(CleanupFailure::new(
                        item,
                        "此条目已排除，或包含已排除的条目",
                        Some(LocalizedMessage::new("core.cleanup.excluded")),
                    ));
                    continue;
                }
            }

            if is_repo_worktree
                || options.verify_project_selection
                || options.scanned_snapshots.is_some()
            {
                let snapshot = options
                    .scanned_snapshots
                    .and_then(|map| map.get(&item.id))
                    .or(item.cleanup_snapshot.as_ref());
                let Some(snapshot) = snapshot.filter(|s| s.modified_at.is_some()) else {
                    failed.push(CleanupFailure::new(
                        item,
                        "扫描时无法验证条目的文件身份或修改时间，请重新扫描",
                        Some(LocalizedMessage::new("core.cleanup.snapshotUnverifiable")),
                    ));
                    continue;
                };
                // 用户显式风险确认覆盖的活跃会话目录：放行内容变化，仅复核根身份。
                if is_override && item.is_guarded_active_session() {
                    if let Some(detail) = snapshot.root_identity_change_reason(&url, platform) {
                        failed.push(CleanupFailure::new(
                            item,
                            detail.reason,
                            Some(detail.localized),
                        ));
                        continue;
                    }
                } else if let Some(detail) = snapshot.change_reason_detail(&url, platform) {
                    failed.push(CleanupFailure::new(
                        item,
                        detail.reason,
                        Some(detail.localized),
                    ));
                    continue;
                }
            }

            if is_repo_worktree {
                let Some(hook) = options.worktree_hook else {
                    skipped_protected.push(CleanupFailure::new(
                        item,
                        "无法验证 Git worktree 锁定状态，已跳过保护",
                        Some(LocalizedMessage::new("core.worktree.unverifiedBlocked")),
                    ));
                    continue;
                };
                match hook.pre_check_repo_worktree(&item, &url) {
                    WorktreePreTrashOutcome::Proceed(state) => worktree_state = Some(state),
                    WorktreePreTrashOutcome::SkipProtected { reason, localized } => {
                        skipped_protected.push(CleanupFailure::new(
                            item,
                            reason,
                            Some(localized),
                        ));
                        continue;
                    }
                    WorktreePreTrashOutcome::Failed { reason, localized } => {
                        failed.push(CleanupFailure::new(item, reason, Some(localized)));
                        continue;
                    }
                }
            }

            match self.performer.trash_item(&url) {
                Ok(resulting_path) => {
                    trashed_normalized_paths.push(normalized_path);
                    if let (Some(hook), Some(state)) = (options.worktree_hook, worktree_state) {
                        hook.post_trash_cleanup(
                            &item,
                            is_repo_worktree,
                            state,
                            self.performer.as_ref(),
                        );
                    }
                    if is_override && item.is_guarded_active_session() {
                        overridden_active_session_names.push(item.preferred_display_title());
                    }
                    let record = TrashedItemRecord::new(item, resulting_path, Some(live_size));
                    trashed_bytes = trashed_bytes.saturating_add(record.trashed_bytes);
                    trashed.push(record);
                }
                Err(err) => {
                    let detail = err.to_string();
                    failed.push(CleanupFailure::new(
                        item,
                        format!("移入废纸篓失败：{detail}"),
                        Some(LocalizedMessage::with_param(
                            "core.cleanup.trashFailed",
                            "detail",
                            LocalizedParam::String(detail),
                        )),
                    ));
                }
            }
        }

        let guarded_count = guarded_active_session_names.len();
        let overridden_count = overridden_active_session_names.len();
        CleanupResult {
            trashed_items: trashed,
            skipped_protected_items: skipped_protected,
            failed_items: failed,
            freed_bytes: trashed_bytes,
            completed_at: FileTimestamp::now(),
            session_guard: SessionGuardSummary {
                guarded_active_session_count: guarded_count,
                overridden_active_session_count: overridden_count,
                running_lock_blocked_count,
                guarded_active_session_names,
                overridden_active_session_names,
            },
        }
    }
}
