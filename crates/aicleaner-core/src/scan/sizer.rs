use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::models::{LocalizedParam, RuleSafetyProfile};
use crate::platform::{
    FileIdentity, FileKind, FileTimestamp, HostPlatformAdapter, PlatformAdapter, PlatformKind,
    PlatformPath,
};
use crate::safety::{FileCleanupSnapshot, FileCleanupSnapshotBuilder, SafetyDecision, SafetyGuard};

/// 单次目录/文件只读体积与安全检测的统计结果（1:1 port of Swift `PathInspectionResult`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathInspectionResult {
    pub size_bytes: i64,
    pub file_count: usize,
    pub modified_at: FileTimestamp,
    pub is_directory: bool,
    /// 若在目录内发现受保护文件/目录，记录首个命中信息以触发安全拦截
    pub protected_descendant_reason: Option<String>,
    /// 当 `capture_snapshot == true` 且完整遍历无异常时，单次遍历同步捕获的 TOCTOU 快照
    pub cleanup_snapshot: Option<FileCleanupSnapshot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct HardLinkKey {
    volume_id: u64,
    file_id: u64,
    file_id_high: u64,
}

struct OverrideChecks<'a> {
    guard_policy: &'a SafetyGuard,
    decision: SafetyDecision,
}

impl OverrideChecks<'_> {
    fn record(&mut self, result: SafetyDecision) {
        if self.decision.is_allowed() {
            self.decision = result;
        }
    }
}

pub struct InspectOptions<'a> {
    pub safety_guard: Option<&'a SafetyGuard>,
    pub safety_profile: RuleSafetyProfile,
    pub descendant_validator: Option<&'a dyn Fn(&Path, &FileIdentity) -> Option<String>>,
    pub capture_snapshot: bool,
    pub continue_sizing_when_protected: bool,
    pub is_cancelled: &'a dyn Fn() -> bool,
}

impl Default for InspectOptions<'_> {
    fn default() -> Self {
        Self {
            safety_guard: None,
            safety_profile: RuleSafetyProfile::Standard,
            descendant_validator: None,
            capture_snapshot: false,
            continue_sizing_when_protected: false,
            is_cancelled: &|| false,
        }
    }
}

/// 严格只读的目录体积与元数据计算器（1:1 port of Swift `DirectorySizer`）：
/// - 全部经由 `PlatformAdapter` 读取文件身份与目录子项，不修改任何文件或目录属性；
/// - 绝不递归穿透符号链接或 Windows 重解析点/目录联接，避免循环引用、越界与重复计费；
/// - 硬链接去重计费（按 `(volume_id, file_id, file_id_high)`）；
/// - 同步检测内部是否存在受保护的凭据/配置/数据库文件或特殊系统节点；
/// - 可选在同一次遍历内构建 `FileCleanupSnapshot`，消除二次全树递归扫描。
#[derive(Clone)]
pub struct DirectorySizer {
    platform: Arc<dyn PlatformAdapter>,
}

impl DirectorySizer {
    pub fn default_host() -> Self {
        Self {
            platform: Arc::new(HostPlatformAdapter::new()),
        }
    }

    pub fn new(platform: Arc<dyn PlatformAdapter>) -> Self {
        Self { platform }
    }

    pub fn platform(&self) -> &dyn PlatformAdapter {
        self.platform.as_ref()
    }

    pub fn inspect(&self, path: &Path, options: InspectOptions<'_>) -> Option<PathInspectionResult> {
        self.inspect_internal(path, options, None)
    }

    /// Size a protected rule and determine whether it can be explicitly overridden in the same walk.
    pub fn inspect_for_override(
        path: &Path,
        safety_guard: &SafetyGuard,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Option<(PathInspectionResult, SafetyDecision)> {
        if is_cancelled() {
            return None;
        }
        let mut checks = OverrideChecks {
            guard_policy: safety_guard,
            decision: safety_guard.validate_user_override_target(path),
        };
        let sizer = Self::new(safety_guard.platform_arc());
        let inspection = sizer.inspect_internal(
            path,
            InspectOptions {
                safety_guard: None,
                safety_profile: RuleSafetyProfile::Standard,
                descendant_validator: None,
                capture_snapshot: true,
                continue_sizing_when_protected: true,
                is_cancelled,
            },
            Some(&mut checks),
        )?;
        Some((inspection, checks.decision))
    }

    fn inspect_internal(
        &self,
        path: &Path,
        options: InspectOptions<'_>,
        mut override_checks: Option<&mut OverrideChecks<'_>>,
    ) -> Option<PathInspectionResult> {
        if (options.is_cancelled)() {
            return None;
        }
        let root_identity = self.platform.identity(path).ok()?;

        if options.safety_guard.is_some() && root_identity.kind.is_special_node() {
            let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(path));
            return Some(PathInspectionResult {
                size_bytes: 0,
                file_count: 0,
                modified_at: root_identity.modified_timestamp,
                is_directory: false,
                protected_descendant_reason: Some(format!(
                    "{name}：特殊系统节点（Socket/FIFO/设备文件）不允许清理"
                )),
                cleanup_snapshot: None,
            });
        }

        let is_directory = root_identity.kind == FileKind::Directory;
        let mut latest_modified = root_identity.modified_timestamp;
        let mut snapshot_builder = if options.capture_snapshot {
            FileCleanupSnapshotBuilder::new(&root_identity)
        } else {
            None
        };

        if override_checks
            .as_ref()
            .is_some_and(|c| !c.decision.is_allowed())
        {
            if let Some(ref mut b) = snapshot_builder {
                b.invalidate();
            }
        }

        if !is_directory {
            return Some(PathInspectionResult {
                size_bytes: root_identity.size.max(0),
                file_count: 1,
                modified_at: latest_modified,
                is_directory: false,
                protected_descendant_reason: None,
                cleanup_snapshot: snapshot_builder.and_then(|b| b.finish_non_directory()),
            });
        }

        let mut total_bytes: i64 = 0;
        let mut total_files: usize = 0;
        let mut protected_reason: Option<String> = None;
        let mut seen_hard_links: HashSet<HardLinkKey> = HashSet::new();

        let mut dir_stack: Vec<(PathBuf, String)> = vec![(path.to_path_buf(), String::new())];
        while let Some((current_dir, prefix)) = dir_stack.pop() {
            if !(options.continue_sizing_when_protected || protected_reason.is_none()) {
                break;
            }
            if (options.is_cancelled)() {
                if let Some(ref mut b) = snapshot_builder {
                    b.invalidate();
                }
                break;
            }

            let children = match self.platform.contents_of_directory(&current_dir) {
                Ok(c) => c,
                Err(_) => {
                    if let Some(ref mut b) = snapshot_builder {
                        b.invalidate();
                    }
                    if let Some(ref mut checks) = override_checks {
                        checks.record(SafetyDecision::blocked_key(
                            "无法检查目录内容",
                            "safety.cannotInspectDir",
                        ));
                    }
                    if options.safety_guard.is_some()
                        && (self.platform.platform() != PlatformKind::Macos
                            || matches!(
                                options.safety_profile,
                                RuleSafetyProfile::RepoWorktree | RuleSafetyProfile::DevCache
                            ))
                    {
                        if protected_reason.is_none() {
                            let name = PlatformPath::last_path_component(
                                &PlatformPath::normalize_path(&current_dir),
                            );
                            protected_reason = Some(format!("无法检查目录：{name}"));
                        }
                    }
                    continue;
                }
            };

            for child_path in children {
                if (options.is_cancelled)() {
                    if let Some(ref mut b) = snapshot_builder {
                        b.invalidate();
                    }
                    break;
                }
                let child_name =
                    PlatformPath::last_path_component(&PlatformPath::normalize_path(&child_path));
                let Ok(identity) = self.platform.identity(&child_path) else {
                    if let Some(ref mut b) = snapshot_builder {
                        b.invalidate();
                    }
                    if let Some(ref mut checks) = override_checks {
                        checks.record(SafetyDecision::blocked_param(
                            format!("无法检查目录内的条目：{child_name}"),
                            "safety.cannotInspectDirEntry",
                            "name",
                            LocalizedParam::String(child_name.clone()),
                        ));
                    }
                    if options.safety_guard.is_some()
                        && (self.platform.platform() != PlatformKind::Macos
                            || matches!(
                                options.safety_profile,
                                RuleSafetyProfile::RepoWorktree | RuleSafetyProfile::DevCache
                            ))
                    {
                        if protected_reason.is_none() {
                            protected_reason = Some(format!("无法检查目录内的条目：{child_name}"));
                        }
                        if !options.continue_sizing_when_protected {
                            break;
                        }
                    }
                    continue;
                };

                if let Some(ref mut checks) = override_checks {
                    if checks.decision.is_allowed() {
                        let decision = checks.guard_policy.validate_recursive_descendant(
                            &child_path,
                            &identity,
                            path,
                            &root_identity,
                            true,
                            options.safety_profile,
                        );
                        if !decision.is_allowed() {
                            if let Some(ref mut b) = snapshot_builder {
                                b.invalidate();
                            }
                        }
                        checks.record(decision);
                    }
                    if checks.guard_policy.is_nested_mount(
                        &identity,
                        &root_identity,
                        options.safety_profile,
                    ) {
                        continue;
                    }
                }

                let child_is_link = identity.kind.is_link_or_reparse_point();
                let child_is_dir = identity.kind == FileKind::Directory;

                if let Some(guard) = options.safety_guard {
                    if (self.platform.platform() == PlatformKind::Linux
                        || matches!(
                            options.safety_profile,
                            RuleSafetyProfile::RepoWorktree | RuleSafetyProfile::DevCache
                        ))
                        && child_is_dir
                        && identity.volume_id != root_identity.volume_id
                    {
                        if let Some(ref mut b) = snapshot_builder {
                            b.invalidate();
                        }
                        if protected_reason.is_none() {
                            protected_reason = Some(format!("目录内包含其他挂载卷：{child_name}"));
                        }
                        if !options.continue_sizing_when_protected {
                            break;
                        }
                        continue;
                    }
                    let decision = guard.validate_descendant(
                        &child_path,
                        &identity,
                        false,
                        options.safety_profile,
                        Some(path),
                    );
                    if let Some(reason) = decision.block_reason() {
                        if let Some(ref mut b) = snapshot_builder {
                            b.invalidate();
                        }
                        if protected_reason.is_none() {
                            protected_reason = Some(format!("{child_name}：{reason}"));
                        }
                        if !options.continue_sizing_when_protected {
                            break;
                        }
                    }
                }

                if let Some(validator) = options.descendant_validator {
                    if let Some(reason) = validator(&child_path, &identity) {
                        if let Some(ref mut b) = snapshot_builder {
                            b.invalidate();
                        }
                        if protected_reason.is_none() {
                            protected_reason = Some(reason);
                        }
                        if !options.continue_sizing_when_protected {
                            break;
                        }
                    }
                }

                let relative_path = if let Some(ref mut b) = snapshot_builder {
                    let rel = if prefix.is_empty() {
                        child_name.clone()
                    } else {
                        format!("{prefix}/{child_name}")
                    };
                    b.record_descendant(&rel, &identity);
                    rel
                } else {
                    String::new()
                };

                if identity.modified_timestamp > latest_modified {
                    latest_modified = identity.modified_timestamp;
                }

                if child_is_link {
                    // 绝不跟随符号链接或 Windows 重解析点/目录联接深入子目录，按链接本身大小计入 1 项
                    total_bytes = total_bytes.saturating_add(identity.size.max(0));
                    total_files += 1;
                    continue;
                }

                if identity.kind == FileKind::Regular {
                    let should_count_bytes = if identity.link_count.is_some_and(|c| c > 1)
                        && (identity.file_id != 0 || identity.file_id_high != 0)
                    {
                        let key = HardLinkKey {
                            volume_id: identity.volume_id,
                            file_id: identity.file_id,
                            file_id_high: identity.file_id_high,
                        };
                        seen_hard_links.insert(key)
                    } else {
                        true
                    };
                    if should_count_bytes {
                        total_bytes = total_bytes.saturating_add(identity.size.max(0));
                    }
                    total_files += 1;
                } else if child_is_dir {
                    dir_stack.push((child_path, relative_path));
                }
            }
        }

        let snapshot = if protected_reason.is_none() && !(options.is_cancelled)() {
            snapshot_builder.and_then(|b| b.finish_directory(path, self.platform.as_ref()))
        } else {
            None
        };

        Some(PathInspectionResult {
            size_bytes: total_bytes,
            file_count: total_files,
            modified_at: latest_modified,
            is_directory: true,
            protected_descendant_reason: protected_reason,
            cleanup_snapshot: snapshot,
        })
    }
}
