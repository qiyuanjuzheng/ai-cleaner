use std::collections::HashSet;
use std::sync::Arc;

use crate::models::{LocalizedMessage, LocalizedParam};
use crate::platform::{FileTimestamp, PlatformAdapter, PlatformFileError, PlatformPath};
use crate::safety::{PlatformTrashPerformer, SafetyGuard, TrashPerforming};
use crate::storage::ProjectProtectionStore;
use crate::uninstall::models::{
    FileIdentityToken, TrashedUninstallRecord, UninstallBlocker, UninstallEntryKind,
    UninstallFailure, UninstallPackageOutcome, UninstallPlan, UninstallResult,
};
use crate::uninstall::planner::UninstallPlanner;
use crate::uninstall::runner::{
    PackageManagerRunner, RunningProcessListing, RunningProcessMatcher, SystemRunningProcessLister,
};
use crate::uninstall::windows_registry::{
    SystemWindowsUninstallerRunner, WindowsUninstallerRunning,
};

/// 执行卸载计划：先包管理器与官方卸载向导步骤，再逐个把残留与数据目标移入系统废纸篓/回收站。
#[derive(Clone)]
pub struct UninstallExecutor {
    pub safety_guard: SafetyGuard,
    platform: Arc<dyn PlatformAdapter>,
    runner: PackageManagerRunner,
    process_lister: Arc<dyn RunningProcessListing>,
    windows_uninstaller_runner: Arc<dyn WindowsUninstallerRunning>,
    performer: Arc<dyn TrashPerforming>,
    project_protection: Option<ProjectProtectionStore>,
}

impl UninstallExecutor {
    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        safety_guard: Option<SafetyGuard>,
        runner: Option<PackageManagerRunner>,
        process_lister: Option<Arc<dyn RunningProcessListing>>,
        performer: Option<Arc<dyn TrashPerforming>>,
        project_protection: Option<ProjectProtectionStore>,
    ) -> Self {
        let guard_to_use =
            safety_guard.unwrap_or_else(|| SafetyGuard::new(Arc::clone(&platform), None, HashSet::new()));
        let runner = runner.unwrap_or_else(|| PackageManagerRunner::new(Arc::clone(&platform), None, None));
        let process_lister = process_lister.unwrap_or_else(|| {
            Arc::new(SystemRunningProcessLister::new(platform.platform(), None))
        });
        let windows_uninstaller_runner: Arc<dyn WindowsUninstallerRunning> =
            Arc::new(SystemWindowsUninstallerRunner);
        let performer = performer
            .unwrap_or_else(|| Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform))));
        Self {
            safety_guard: guard_to_use,
            platform,
            runner,
            process_lister,
            windows_uninstaller_runner,
            performer,
            project_protection,
        }
    }

    pub fn with_windows_uninstaller_runner(
        mut self,
        runner: Arc<dyn WindowsUninstallerRunning>,
    ) -> Self {
        self.windows_uninstaller_runner = runner;
        self
    }

    pub fn execute(&self, plan: &UninstallPlan, is_cancelled: &dyn Fn() -> bool) -> UninstallResult {
        let mut trashed: Vec<TrashedUninstallRecord> = Vec::new();
        let mut package_outcomes: Vec<UninstallPackageOutcome> = Vec::new();
        let mut skipped: Vec<UninstallFailure> = Vec::new();
        let mut failed: Vec<UninstallFailure> = Vec::new();
        let mut freed: i64 = 0;

        let finish = |trashed, package_outcomes, skipped, failed, freed| UninstallResult {
            client_id: plan.client_id.clone(),
            client_name: plan.client_name.clone(),
            trashed,
            package_outcomes,
            skipped,
            failed,
            freed_bytes: freed,
            completed_at: FileTimestamp::now(),
        };

        // 执行前再次阻断：客户端在预览之后可能已被重新启动。
        let mut blockers = plan.blockers.clone();
        if let Some(process) = RunningProcessMatcher::first_match(
            &self.process_lister.running_executables(),
            &plan.running_check.app_paths,
            &plan.running_check.process_names,
            self.platform.paths_are_case_insensitive(),
            &plan.running_check.excluded_app_paths,
        ) {
            let candidate = UninstallBlocker::Running { process };
            if !blockers.contains(&candidate) {
                blockers.push(candidate);
            }
        }
        if let Some(blocker) = blockers.first() {
            let reason = blocker.message();
            skipped = plan
                .entries
                .iter()
                .map(|entry| UninstallFailure {
                    entry: entry.clone(),
                    reason: reason.clone(),
                    reason_message: None,
                })
                .collect();
            return finish(trashed, package_outcomes, skipped, failed, freed);
        }

        let mut protected_paths: Vec<String> = Vec::new();
        let mut protection_unreadable = false;
        if let Some(ref store) = self.project_protection {
            match store.load_uninstall_protected_paths() {
                Ok(paths) => {
                    protected_paths = paths.iter().map(|p| PlatformPath::normalize(p)).collect();
                }
                Err(_) => protection_unreadable = true,
            }
        }
        let case_insensitive = self.platform.paths_are_case_insensitive();

        for entry in plan.entries.iter().filter(|e| e.is_package()) {
            let Some(ref step) = entry.package_step else {
                continue;
            };
            if is_cancelled() {
                break;
            }
            let outcome = self.runner.uninstall(step);
            package_outcomes.push(UninstallPackageOutcome {
                entry: entry.clone(),
                command_line: step.command_line(),
                success: outcome.success,
                message: outcome.message,
                message_detail: outcome.message_detail,
            });
        }

        // Windows 官方卸载向导步骤：拉起应用自带卸载程序并等待完成；若用户取消向导，则跳过后续残留/数据清理。
        let mut native_uninstaller_succeeded = false;
        let mut native_uninstaller_aborted = false;
        for entry in plan.entries.iter().filter(|e| e.is_native_uninstaller()) {
            let Some(ref step) = entry.windows_uninstaller else {
                continue;
            };
            if is_cancelled() {
                native_uninstaller_aborted = true;
                break;
            }
            let outcome = self.windows_uninstaller_runner.run(
                step,
                self.platform.as_ref(),
                is_cancelled,
            );
            if outcome.success {
                native_uninstaller_succeeded = true;
                freed += entry.size_bytes.max(0);
            } else {
                native_uninstaller_aborted = true;
            }
            package_outcomes.push(UninstallPackageOutcome {
                entry: entry.clone(),
                command_line: step.command_line(),
                success: outcome.success,
                message: outcome.message,
                message_detail: outcome.message_detail,
            });
        }

        if native_uninstaller_aborted {
            for entry in plan.entries.iter().filter(|e| !e.is_external_command()) {
                skipped.push(UninstallFailure {
                    entry: entry.clone(),
                    reason: "官方卸载向导未完成，已跳过后续残留与数据清理".to_string(),
                    reason_message: Some(LocalizedMessage::new(
                        "core.uninstall.skippedAfterNativeUninstallerAbort",
                    )),
                });
            }
            return finish(trashed, package_outcomes, skipped, failed, freed);
        }

        for entry in plan.entries.iter().filter(|e| !e.is_external_command()) {
            if is_cancelled() {
                break;
            }
            let Some(ref path) = entry.path else {
                continue;
            };
            let normalized = PlatformPath::normalize_path(path);

            let target_check = self.safety_guard.validate_uninstall_target(path);
            if let Some(reason) = target_check.block_reason() {
                skipped.push(UninstallFailure {
                    entry: entry.clone(),
                    reason: reason.to_string(),
                    reason_message: target_check.localized_reason().cloned(),
                });
                continue;
            }
            if protection_unreadable {
                failed.push(UninstallFailure {
                    entry: entry.clone(),
                    reason: "无法读取项目保护设置，请检查设置后重试".to_string(),
                    reason_message: Some(LocalizedMessage::new(
                        "core.cleanup.projectProtectionUnreadable",
                    )),
                });
                continue;
            }
            if let Some((reason, localized)) = UninstallPlanner::project_protection_reason_detail(
                entry.tier,
                &normalized,
                &protected_paths,
                case_insensitive,
            ) {
                skipped.push(UninstallFailure {
                    entry: entry.clone(),
                    reason,
                    reason_message: Some(localized),
                });
                continue;
            }
            let identity = match self.platform.identity(path) {
                Ok(id) => id,
                Err(PlatformFileError::NotFound(_)) if native_uninstaller_succeeded => {
                    // 官方卸载向导已完成并同步移除了该残留项，无需重复报错。
                    continue;
                }
                Err(_) => {
                    failed.push(UninstallFailure {
                        entry: entry.clone(),
                        reason: "条目不存在或已被外部移除".to_string(),
                        reason_message: Some(LocalizedMessage::new(
                            "core.cleanup.missingOrRemoved",
                        )),
                    });
                    continue;
                }
            };
            if let Some(ref token) = entry.identity_token {
                if *token != FileIdentityToken::from_identity(&identity) {
                    failed.push(UninstallFailure {
                        entry: entry.clone(),
                        reason: "条目在预览后被替换，请重新预览".to_string(),
                        reason_message: Some(LocalizedMessage::new(
                            "core.uninstall.replacedAfterPreview",
                        )),
                    });
                    continue;
                }
            }
            let recursive_check = self
                .safety_guard
                .validate_uninstall_target_recursively(path, is_cancelled);
            if is_cancelled() {
                break;
            }
            if let Some(reason) = recursive_check.block_reason() {
                skipped.push(UninstallFailure {
                    entry: entry.clone(),
                    reason: reason.to_string(),
                    reason_message: recursive_check.localized_reason().cloned(),
                });
                continue;
            }

            match self.performer.trash_item(path) {
                Ok(location) => {
                    let bytes = entry.size_bytes.max(0);
                    trashed.push(TrashedUninstallRecord {
                        entry: entry.clone(),
                        resulting_trash_path: location,
                        trashed_bytes: bytes,
                    });
                    freed += bytes;
                }
                Err(err) => {
                    let detail = err.to_string();
                    let (trash_label, fm_label) = match self.platform.platform() {
                        crate::platform::PlatformKind::Windows => ("回收站", "文件资源管理器"),
                        crate::platform::PlatformKind::Linux => ("回收站", "文件管理器"),
                        crate::platform::PlatformKind::Macos => ("废纸篓", "访达"),
                    };
                    let hint = if entry.kind == UninstallEntryKind::AppBundle {
                        format!("（若应用由管理员安装，请在{fm_label}中手动移除）")
                    } else {
                        String::new()
                    };
                    let key = if entry.kind == UninstallEntryKind::AppBundle {
                        "core.uninstall.trashAppFailed"
                    } else {
                        "core.cleanup.trashFailed"
                    };
                    failed.push(UninstallFailure {
                        entry: entry.clone(),
                        reason: format!("移入{trash_label}失败：{detail}{hint}"),
                        reason_message: Some(LocalizedMessage::with_param(
                            key,
                            "detail",
                            LocalizedParam::String(detail),
                        )),
                    });
                }
            }
        }

        finish(trashed, package_outcomes, skipped, failed, freed)
    }
}
