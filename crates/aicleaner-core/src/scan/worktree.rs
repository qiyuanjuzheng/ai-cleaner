use std::any::Any;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::models::{
    CleanableItem, CleanupRecommendation, GitWorktreeInfo, LocalizedMessage, RuleSafetyProfile,
    ScanCategory, SessionProjectEvidence, WorktreeDirectoryIdentity, WorktreeRegistrationIdentity,
};
use crate::platform::{
    FileIdentity, FileKind, HostPlatformAdapter, PlatformAdapter, PlatformFileError, PlatformKind,
    PlatformPath,
};
use crate::process::{ProcessLaunching, SystemProcessLauncher};
use crate::rules::{AIClientProfile, ProfileKind};
use crate::safety::{
    FileCleanupSnapshot, SafetyDecision, SafetyGuard, TrashPerforming, WorktreeCleanupHook,
    WorktreePreTrashOutcome,
};
use crate::scan::engine::{RepoWorktreeScanResult, WorktreeScanHook};
use crate::scan::project::{ProjectSpaceID, ProjectSpaceIndex, ProjectSpaceResolution};
use crate::scan::sizer::{DirectorySizer, InspectOptions};
use crate::storage::{ExcludedItemMatcher, RepoRoot};

/// 面向 linked Git worktree 的只读探测与移入废纸篓后的安全元数据清理服务（1:1 port of Swift `GitWorktreeService`）。
///
/// 安全约束：
/// - 绝不执行 `git worktree remove` 或任何永久删除命令；
/// - 所有 `git` 调用均以固定 `argv` 数组经 `ProcessLaunching` 执行，绝不经过 shell；
/// - 扫描期状态探测固定传入 `GIT_OPTIONAL_LOCKS=0`，确保严格只读、不写 `index.lock`；
/// - `prune_worktree` 仅在目标目录已移入废纸篓且不存在 `locked` 标记时执行 `git --git-dir <common> worktree prune`。
#[derive(Clone)]
pub struct GitWorktreeService {
    platform: Arc<dyn PlatformAdapter>,
    launcher: Arc<dyn ProcessLaunching>,
    git_executable_override: Option<PathBuf>,
}

impl GitWorktreeService {
    pub const STATUS_TIMEOUT: Duration = Duration::from_secs(5);
    pub const PRUNE_TIMEOUT: Duration = Duration::from_secs(10);
    const MAX_POINTER_BYTES: usize = 4096;
    const OUTPUT_LIMIT: usize = 8192;

    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        launcher: Option<Arc<dyn ProcessLaunching>>,
        git_executable_override: Option<PathBuf>,
    ) -> Self {
        Self {
            platform,
            launcher: launcher.unwrap_or_else(|| Arc::new(SystemProcessLauncher::new())),
            git_executable_override,
        }
    }

    pub fn platform(&self) -> &dyn PlatformAdapter {
        self.platform.as_ref()
    }

    /// 零进程读取公共 Git 目录的一级登记项。调用方可先按路径筛选，再复核 checkout。
    pub fn enumerate_registered_worktrees(
        &self,
        common_git_dir: &Path,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Vec<PathBuf> {
        if is_cancelled() {
            return Vec::new();
        }
        let Some(common_path) = self.normalized_file_path(common_git_dir) else {
            return Vec::new();
        };
        let worktrees_dir = common_path.join("worktrees");
        if self.directory_identity(&worktrees_dir).is_none() {
            return Vec::new();
        }
        let Ok(entries) = self.platform.contents_of_directory(&worktrees_dir) else {
            return Vec::new();
        };

        let case_insensitive = !self.platform.volume_is_case_sensitive(&common_path);
        let common_parent = common_path.parent().map(Path::to_path_buf);
        let mut seen = HashSet::new();
        let mut worktrees = Vec::new();

        for entry in entries {
            if is_cancelled() {
                break;
            }
            let Some(entry_parent) = entry.parent() else {
                continue;
            };
            if !self.paths_match(entry_parent, &worktrees_dir, case_insensitive)
                || self.directory_identity(&entry).is_none()
            {
                continue;
            }
            let Some(backlink) = self.read_pointer(&entry.join("gitdir")) else {
                continue;
            };
            let Some(dot_git_path) = self.resolve_git_path(&backlink.0, &entry) else {
                continue;
            };
            let dot_git_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(
                &dot_git_path,
            ));
            if !dot_git_name.eq_ignore_ascii_case(".git") {
                continue;
            }
            let Some(checkout_path) = dot_git_path.parent().map(Path::to_path_buf) else {
                continue;
            };
            if self.paths_match(&checkout_path, &common_path, case_insensitive)
                || common_parent
                    .as_deref()
                    .is_some_and(|cp| self.paths_match(&checkout_path, cp, case_insensitive))
                || PlatformPath::is_root(&PlatformPath::normalize_path(&checkout_path))
            {
                continue;
            }
            let key = PlatformPath::comparison_key(
                &PlatformPath::normalize_path(&checkout_path),
                case_insensitive,
            );
            if seen.insert(key) {
                worktrees.push(checkout_path);
            }
        }
        worktrees
    }

    /// 双向复核 checkout 指针、管理目录中的 `commondir` 和回指 checkout 的 `gitdir`。
    pub fn inspect_worktree(
        &self,
        worktree_path: &Path,
        check_dirty_status: bool,
        expected_common_git_dir: Option<&Path>,
    ) -> Option<GitWorktreeInfo> {
        let checkout_path = self.normalized_file_path(worktree_path)?;
        if PlatformPath::is_root(&PlatformPath::normalize_path(&checkout_path))
            || self.directory_identity(&checkout_path).is_none()
        {
            return None;
        }
        let dot_git_path = checkout_path.join(".git");
        let (dot_git_text, dot_git_identity) = self.read_pointer(&dot_git_path)?;
        let raw_git_dir = Self::parse_git_dir_pointer(&dot_git_text)?;
        let git_dir_path = self.resolve_git_path(raw_git_dir, &checkout_path)?;
        let common_path = git_dir_path.parent()?.parent()?.to_path_buf();

        if let Some(expected) = expected_common_git_dir {
            let expected_path = self.normalized_file_path(expected)?;
            if self.directory_identity(&expected_path).is_none() {
                return None;
            }
            let ci = !self.platform.volume_is_case_sensitive(&expected_path);
            if !self.paths_match(&common_path, &expected_path, ci) {
                return None;
            }
        }

        let registration =
            self.registration_identity(&checkout_path, &git_dir_path, &common_path)?;
        if self.platform.identity(&dot_git_path).ok().as_ref() != Some(&dot_git_identity) {
            return None;
        }

        let is_locked = !self.is_missing(&git_dir_path.join("locked"));
        let (has_uncommitted_changes, has_unmerged_commits) = if check_dirty_status && !is_locked {
            if let Some(git_exe) = self.locate_git_executable() {
                self.inspect_git_status(&git_exe, &checkout_path, &git_dir_path, &common_path)
            } else {
                (None, None)
            }
        } else {
            (None, None)
        };

        Some(GitWorktreeInfo {
            worktree_path: checkout_path,
            git_dir_path,
            common_git_dir_path: common_path,
            is_locked,
            has_uncommitted_changes,
            has_unmerged_commits,
            registration_identity: Some(registration),
        })
    }

    /// An unreadable or linked path is treated as having Git metadata so callers fail closed.
    pub fn may_contain_git_metadata(&self, worktree_path: &Path) -> bool {
        let Some(checkout_path) = self.normalized_file_path(worktree_path) else {
            return true;
        };
        if self.is_missing(&checkout_path) {
            return false;
        }
        if self.directory_identity(&checkout_path).is_none() {
            return true;
        }
        !self.is_missing(&checkout_path.join(".git"))
    }

    /// 工作目录移走后，只允许清理该 checkout 原有且未变动的登记。
    pub fn registration_can_be_trashed(&self, info: &GitWorktreeInfo) -> bool {
        if info.is_locked {
            return false;
        }
        let Some(ref original) = info.registration_identity else {
            return false;
        };
        let Some(current) = self.registration_identity(
            &info.worktree_path,
            &info.git_dir_path,
            &info.common_git_dir_path,
        ) else {
            return false;
        };
        current == *original
            && self.is_missing(&info.git_dir_path.join("locked"))
            && self.is_missing(&info.worktree_path)
    }

    /// 校验普通本地 Git 主仓库目录（真实 `.git` 目录与常规 `HEAD` 文件，且路径链不含符号链接）。
    pub fn inspect_main_repository(&self, repo_path: &Path) -> Option<PathBuf> {
        let normalized_repo = self.normalized_file_path(repo_path)?;
        if PlatformPath::is_root(&PlatformPath::normalize_path(&normalized_repo))
            || self.directory_identity(&normalized_repo).is_none()
        {
            return None;
        }
        let dot_git_path = normalized_repo.join(".git");
        if self.directory_identity(&dot_git_path).is_none()
            || self.read_pointer(&dot_git_path.join("HEAD")).is_none()
        {
            return None;
        }
        Some(dot_git_path)
    }

    /// 校验本地 Git 子模块 checkout（`.git` 常规文件指向真实管理目录，且 `config` 中 `[core] worktree` 反向指向当前 checkout）。
    pub fn inspect_submodule(&self, checkout_path: &Path) -> Option<PathBuf> {
        let normalized_checkout = self.normalized_file_path(checkout_path)?;
        if PlatformPath::is_root(&PlatformPath::normalize_path(&normalized_checkout))
            || self.directory_identity(&normalized_checkout).is_none()
        {
            return None;
        }
        let dot_git_path = normalized_checkout.join(".git");
        let (pointer_text, _) = self.read_pointer(&dot_git_path)?;
        let raw_git_dir = Self::parse_git_dir_pointer(&pointer_text)?;
        let git_dir_path = self.resolve_git_path(raw_git_dir, &normalized_checkout)?;
        if self.directory_identity(&git_dir_path).is_none()
            || self.read_pointer(&git_dir_path.join("HEAD")).is_none()
        {
            return None;
        }
        let case_insensitive = !self.platform.volume_is_case_sensitive(&normalized_checkout);
        if self.paths_match(&git_dir_path, &dot_git_path, case_insensitive) {
            return None;
        }
        let configured_worktree = self.read_core_worktree_config(&git_dir_path)?;
        let resolved_worktree = self.resolve_git_path(&configured_worktree, &git_dir_path)?;
        if !self.paths_match(&resolved_worktree, &normalized_checkout, case_insensitive) {
            return None;
        }
        Some(git_dir_path)
    }

    fn read_core_worktree_config(&self, git_dir_path: &Path) -> Option<String> {
        const MAX_CONFIG_BYTES: usize = 65_536;
        let config_path = git_dir_path.join("config");
        let identity = self.platform.identity(&config_path).ok()?;
        if identity.kind != FileKind::Regular
            || identity.size < 1
            || identity.size > MAX_CONFIG_BYTES as i64
        {
            return None;
        }
        let mut reader = self.platform.open_read_only_regular_file(&config_path)?;
        let data = reader.read_up_to(MAX_CONFIG_BYTES + 1)?;
        if data.len() as i64 != identity.size
            || self.platform.identity(&config_path).ok().as_ref() != Some(&identity)
        {
            return None;
        }
        let content = std::str::from_utf8(&data).ok()?;
        let mut in_core_section = false;
        for raw_line in content.lines() {
            let line = raw_line.trim_matches([' ', '\t']);
            if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
                continue;
            }
            if let Some(rest) = line.strip_prefix('[') {
                if let Some(close) = rest.find(']') {
                    let header = rest[..close].trim_matches([' ', '\t']).to_lowercase();
                    in_core_section = header == "core";
                    continue;
                }
            }
            if !in_core_section {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                if k.trim_matches([' ', '\t']).eq_ignore_ascii_case("worktree") {
                    let value = v.trim_matches([' ', '\t']);
                    if !value.is_empty() {
                        return Some(value.to_string());
                    }
                    return None;
                }
            }
        }
        None
    }

    /// 在工作目录成功移入废纸篓后，调用 `git --git-dir <commonGitDir> worktree prune` 清理主仓库的失效 worktree 登记。
    pub fn prune_worktree(&self, info: &GitWorktreeInfo) -> bool {
        if self.platform.identity(&info.worktree_path).is_ok() {
            return false;
        }
        if self.platform.identity(&info.git_dir_path.join("locked")).is_ok() {
            return false;
        }
        if !matches!(
            self.platform.identity(&info.common_git_dir_path),
            Ok(id) if id.kind == FileKind::Directory
        ) {
            return false;
        }
        let Some(git_exe) = self.locate_git_executable() else {
            return false;
        };
        let args = vec![
            "--git-dir".to_string(),
            PlatformPath::file_system_path(&info.common_git_dir_path),
            "worktree".to_string(),
            "prune".to_string(),
        ];
        self.launcher
            .run(
                &git_exe,
                &args,
                &self.git_environment(false),
                Self::PRUNE_TIMEOUT,
                Self::OUTPUT_LIMIT,
            )
            .is_some_and(|r| r.succeeded())
    }

    // MARK: - Helpers

    fn registration_identity(
        &self,
        checkout_path: &Path,
        git_dir_path: &Path,
        common_path: &Path,
    ) -> Option<WorktreeRegistrationIdentity> {
        if PlatformPath::is_root(&PlatformPath::normalize_path(common_path)) {
            return None;
        }
        let common_directory = self.directory_identity(common_path)?;
        let case_insensitive = !self.platform.volume_is_case_sensitive(common_path);
        let worktrees_dir = common_path.join("worktrees");
        let checkout_parent_path = checkout_path.parent()?;
        let git_dir_parent = git_dir_path.parent()?;
        let common_parent = common_path.parent();

        if !self.paths_match(git_dir_parent, &worktrees_dir, case_insensitive)
            || self.paths_match(checkout_path, common_path, case_insensitive)
            || common_parent
                .is_some_and(|cp| self.paths_match(checkout_path, cp, case_insensitive))
        {
            return None;
        }

        let worktrees_directory = self.directory_identity(&worktrees_dir)?;
        let git_directory = self.directory_identity(git_dir_path)?;
        let checkout_parent = self.directory_identity(checkout_parent_path)?;

        let (common_ptr_text, common_ptr_id) =
            self.read_pointer(&git_dir_path.join("commondir"))?;
        let registered_common = self.resolve_git_path(&common_ptr_text, git_dir_path)?;
        if !self.paths_match(&registered_common, common_path, case_insensitive) {
            return None;
        }

        let (backlink_text, backlink_id) = self.read_pointer(&git_dir_path.join("gitdir"))?;
        let registered_dot_git = self.resolve_git_path(&backlink_text, git_dir_path)?;
        let checkout_ci = !self.platform.volume_is_case_sensitive(checkout_parent_path);
        if !self.paths_match(&registered_dot_git, &checkout_path.join(".git"), checkout_ci) {
            return None;
        }

        Some(WorktreeRegistrationIdentity {
            common_directory,
            worktrees_directory,
            git_directory,
            checkout_parent,
            common_pointer: common_ptr_id,
            backlink: backlink_id,
        })
    }

    pub(crate) fn directory_identity_for(
        platform: &dyn PlatformAdapter,
        path: &Path,
    ) -> Option<WorktreeDirectoryIdentity> {
        let mut chain = vec![PlatformPath::normalize_path(path)];
        while let Some(parent) = chain.last().and_then(|p| PlatformPath::parent(p)) {
            if chain.last().map(String::as_str) == Some(parent.as_str()) {
                break;
            }
            chain.push(parent);
        }
        let mut leaf_identity: Option<FileIdentity> = None;
        for dir_str in chain.iter().rev() {
            let dir_path = PlatformPath::to_path_buf(dir_str);
            let current = platform.identity(&dir_path).ok()?;
            if current.kind != FileKind::Directory {
                return None;
            }
            leaf_identity = Some(current);
        }
        leaf_identity.and_then(|id| WorktreeDirectoryIdentity::from_identity(&id))
    }

    pub(crate) fn directory_identity(&self, path: &Path) -> Option<WorktreeDirectoryIdentity> {
        Self::directory_identity_for(self.platform.as_ref(), path)
    }

    fn is_missing(&self, path: &Path) -> bool {
        matches!(self.platform.identity(path), Err(PlatformFileError::NotFound(_)))
    }

    fn read_pointer(&self, path: &Path) -> Option<(String, FileIdentity)> {
        let identity = self.platform.identity(path).ok()?;
        if identity.kind != FileKind::Regular
            || identity.size < 1
            || identity.size > Self::MAX_POINTER_BYTES as i64
        {
            return None;
        }
        let mut reader = self.platform.open_read_only_regular_file(path)?;
        let data = reader.read_up_to(Self::MAX_POINTER_BYTES + 1)?;
        if data.len() as i64 != identity.size
            || self.platform.identity(path).ok().as_ref() != Some(&identity)
        {
            return None;
        }
        let content = std::str::from_utf8(&data).ok()?;
        if content.starts_with('\n') || content.starts_with('\r') {
            return None;
        }
        let text = content.trim_matches(['\r', '\n']);
        if text.is_empty()
            || text
                .chars()
                .any(|c| (c as u32) <= 0x1F || ((c as u32) >= 0x7F && (c as u32) <= 0x9F))
        {
            return None;
        }
        Some((text.to_string(), identity))
    }

    pub fn parse_git_dir_pointer(content: &str) -> Option<&str> {
        let rest = content.strip_prefix("gitdir: ")?;
        if rest.is_empty() {
            None
        } else {
            Some(rest)
        }
    }

    fn resolve_git_path(&self, raw_path: &str, base_dir: &Path) -> Option<PathBuf> {
        let path = if self.platform.platform() == PlatformKind::Windows {
            raw_path.replace('\\', "/")
        } else {
            raw_path.to_string()
        };
        let is_absolute = if self.platform.platform() == PlatformKind::Windows {
            PlatformPath::is_absolute(&path)
        } else {
            path.starts_with('/')
        };
        let components: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        if components.is_empty() {
            return None;
        }
        let tail: &[&str] = if is_absolute {
            &components
        } else {
            let skip = components
                .iter()
                .take_while(|&&c| c == "." || c == "..")
                .count();
            &components[skip..]
        };
        if tail.contains(&"..") {
            return None;
        }
        let absolute = if is_absolute {
            path
        } else {
            format!("{}/{}", PlatformPath::normalize_path(base_dir), path)
        };
        let normalized = PlatformPath::normalize(&absolute);
        self.normalized_file_path(&PlatformPath::to_path_buf(&normalized))
    }

    fn normalized_file_path(&self, path: &Path) -> Option<PathBuf> {
        let mut norm = PlatformPath::normalize_path(path);
        if norm.is_empty() {
            return None;
        }
        if self.platform.platform() == PlatformKind::Macos {
            for alias in ["/tmp", "/var"] {
                if norm == alias || norm.starts_with(&format!("{alias}/")) {
                    norm = format!("/private{norm}");
                    break;
                }
            }
        }
        Some(PlatformPath::to_path_buf(&norm))
    }

    fn paths_match(&self, lhs: &Path, rhs: &Path, case_insensitive: bool) -> bool {
        let left = PlatformPath::comparison_key(&PlatformPath::normalize_path(lhs), case_insensitive);
        let right = PlatformPath::comparison_key(&PlatformPath::normalize_path(rhs), case_insensitive);
        if left.as_bytes() == right.as_bytes() {
            return true;
        }
        // Git for Windows expands 8.3 short path components (e.g. `RUNNER~1` -> `runneradmin`)
        // when writing `.git` and `worktrees/<name>/gitdir`, while caller paths from `%TEMP%` or
        // `AI_CLEANER_HOME` may retain the 8.3 short form. Verify both paths are symlink/reparse-free
        // and refer to the exact same NTFS object (plus matching parent & leaf name for regular files
        // so hardlinks cannot spoof a match).
        if self.platform.platform() == PlatformKind::Windows
            && (left.contains('~') || right.contains('~'))
        {
            return self.windows_short_long_paths_match(lhs, rhs);
        }
        false
    }

    fn windows_short_long_paths_match(&self, lhs: &Path, rhs: &Path) -> bool {
        let (Ok(lhs_id), Ok(rhs_id)) = (self.platform.identity(lhs), self.platform.identity(rhs))
        else {
            return false;
        };
        if lhs_id.kind != rhs_id.kind
            || lhs_id.kind.is_link_or_reparse_point()
            || lhs_id.volume_id != rhs_id.volume_id
            || lhs_id.file_id != rhs_id.file_id
            || lhs_id.file_id_high != rhs_id.file_id_high
            || (lhs_id.file_id == 0 && lhs_id.file_id_high == 0)
        {
            return false;
        }
        match lhs_id.kind {
            FileKind::Directory => {
                matches!(
                    (self.directory_identity(lhs), self.directory_identity(rhs)),
                    (Some(a), Some(b)) if a == b
                )
            }
            FileKind::Regular => {
                let (Some(lhs_parent), Some(rhs_parent)) = (lhs.parent(), rhs.parent()) else {
                    return false;
                };
                let lhs_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(lhs));
                let rhs_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(rhs));
                if !lhs_name.eq_ignore_ascii_case(&rhs_name) {
                    return false;
                }
                matches!(
                    (self.directory_identity(lhs_parent), self.directory_identity(rhs_parent)),
                    (Some(a), Some(b)) if a == b
                )
            }
            _ => false,
        }
    }

    fn inspect_git_status(
        &self,
        git_exe: &Path,
        checkout_path: &Path,
        git_dir_path: &Path,
        common_path: &Path,
    ) -> (Option<bool>, Option<bool>) {
        let head_path = git_dir_path.join("HEAD");
        let Some((head_text, head_identity)) = self.read_pointer(&head_path) else {
            return (None, None);
        };

        let mut env = self.git_environment(true);
        env.insert(
            "GIT_COMMON_DIR".to_string(),
            PlatformPath::file_system_path(common_path),
        );
        let checkout_str = PlatformPath::file_system_path(checkout_path);
        let base_args = vec![
            "-C".to_string(),
            checkout_str.clone(),
            format!("--git-dir={}", PlatformPath::file_system_path(git_dir_path)),
            format!("--work-tree={checkout_str}"),
            "-c".to_string(),
            "core.fsmonitor=false".to_string(),
        ];

        let run = |command: &[&str]| {
            let mut args = base_args.clone();
            args.extend(command.iter().map(|s| (*s).to_string()));
            self.launcher.run(
                git_exe,
                &args,
                &env,
                Self::STATUS_TIMEOUT,
                Self::OUTPUT_LIMIT,
            )
        };

        let mut dirty: Option<bool> = None;
        if let Some(config) = run(&[
            "config",
            "--includes",
            "--name-only",
            "--get-regexp",
            r"^filter\..*\.(clean|process|required)$",
        ]) {
            if config.exit_code == 1 && !config.timed_out && config.standard_error.is_empty() {
                if let Some(status_res) = run(&[
                    "status",
                    "--porcelain",
                    "--untracked-files=normal",
                    "--ignore-submodules=dirty",
                    "--no-renames",
                ]) {
                    if status_res.succeeded() {
                        if !status_res.standard_output.is_empty() {
                            dirty = Some(true);
                        } else if self.is_missing(&checkout_path.join(".gitmodules")) {
                            dirty = Some(false);
                        }
                    }
                }
            }
        }

        let Some(exclusion) = Self::local_branch_exclusion(&head_text) else {
            return (dirty, None);
        };
        let mut rev_args: Vec<&str> = vec!["rev-list", "--max-count=1", "HEAD", "--not", "--remotes"];
        let excl_refs: Vec<&str> = exclusion.iter().map(String::as_str).collect();
        rev_args.extend(excl_refs);
        rev_args.push("--");
        let Some(rev_res) = run(&rev_args) else {
            return (dirty, None);
        };
        if !rev_res.succeeded()
            || self.platform.identity(&head_path).ok().as_ref() != Some(&head_identity)
        {
            return (dirty, None);
        }
        (dirty, Some(!rev_res.standard_output.trim().is_empty()))
    }

    pub fn local_branch_exclusion(head: &str) -> Option<Vec<String>> {
        if let Some(ref_name) = head.strip_prefix("ref: ") {
            if let Some(branch_suffix) = ref_name.strip_prefix("refs/heads/") {
                if branch_suffix.is_empty()
                    || ref_name.chars().any(|c| " ~^:?*[\\".contains(c))
                {
                    return None;
                }
                return Some(vec![
                    format!("--exclude={ref_name}"),
                    "--glob=refs/heads".to_string(),
                ]);
            }
        }
        let bytes = head.as_bytes();
        if (bytes.len() == 40 || bytes.len() == 64)
            && bytes.iter().all(|b| b.is_ascii_hexdigit())
        {
            return Some(vec!["--branches".to_string()]);
        }
        None
    }

    fn locate_git_executable(&self) -> Option<PathBuf> {
        if let Some(ref override_exe) = self.git_executable_override {
            return Some(override_exe.clone());
        }
        let candidates: Vec<PathBuf> = match self.platform.platform() {
            PlatformKind::Macos | PlatformKind::Linux => vec![
                PathBuf::from("/usr/bin/git"),
                PathBuf::from("/opt/homebrew/bin/git"),
                PathBuf::from("/usr/local/bin/git"),
                PathBuf::from("/bin/git"),
            ],
            PlatformKind::Windows => {
                let mut list = Vec::new();
                if let Some(pf) = self
                    .platform
                    .environment_variable("ProgramFiles")
                    .filter(|s| !s.is_empty())
                {
                    list.push(PathBuf::from(&pf).join(r"Git\cmd\git.exe"));
                    list.push(PathBuf::from(&pf).join(r"Git\bin\git.exe"));
                }
                if let Some(pf86) = self
                    .platform
                    .environment_variable("ProgramFiles(x86)")
                    .filter(|s| !s.is_empty())
                {
                    list.push(PathBuf::from(&pf86).join(r"Git\cmd\git.exe"));
                    list.push(PathBuf::from(&pf86).join(r"Git\bin\git.exe"));
                }
                if let Some(local_app_data) = self
                    .platform
                    .resolve(crate::platform::PathPlaceholder::LocalAppData)
                {
                    list.push(local_app_data.join(r"Programs\Git\cmd\git.exe"));
                    list.push(local_app_data.join(r"Programs\Git\bin\git.exe"));
                    list.push(local_app_data.join(r"Microsoft\WinGet\Links\git.exe"));
                }
                let home = self.platform.home_directory();
                list.push(home.join(r"scoop\shims\git.exe"));
                list.push(PathBuf::from(r"C:\ProgramData\chocolatey\bin\git.exe"));
                list.push(PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"));
                list.push(PathBuf::from(r"C:\Program Files\Git\bin\git.exe"));
                list.push(PathBuf::from(r"C:\Program Files (x86)\Git\cmd\git.exe"));
                list.push(PathBuf::from(r"C:\Program Files (x86)\Git\bin\git.exe"));
                list
            }
        };
        for cand in candidates {
            if HostPlatformAdapter::is_executable_file(&cand) {
                return Some(cand);
            }
        }
        None
    }

    fn git_environment(&self, read_only: bool) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        env.insert("LC_ALL".to_string(), "C".to_string());
        env.insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
        if self.platform.platform() == PlatformKind::Windows {
            for key in ["SystemRoot", "COMSPEC", "PATH", "TEMP", "TMP", "USERPROFILE"] {
                if let Some(val) = self.platform.environment_variable(key) {
                    if !val.is_empty() {
                        env.insert(key.to_string(), val);
                    }
                }
            }
        } else {
            env.insert(
                "PATH".to_string(),
                "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin".to_string(),
            );
        }
        if read_only {
            env.insert("GIT_OPTIONAL_LOCKS".to_string(), "0".to_string());
            env.insert("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string());
            env.insert(
                "GIT_CONFIG_GLOBAL".to_string(),
                if self.platform.platform() == PlatformKind::Windows {
                    "NUL".to_string()
                } else {
                    "/dev/null".to_string()
                },
            );
            env.insert("GIT_NO_LAZY_FETCH".to_string(), "1".to_string());
            env.insert("GIT_ALLOW_PROTOCOL".to_string(), String::new());
            env.insert("GIT_NO_REPLACE_OBJECTS".to_string(), "1".to_string());
        }
        env
    }
}

/// Discovers client-owned and generic linked Git worktrees (1:1 port of Swift `RepoWorktreeScanner`).
#[derive(Clone)]
pub struct RepoWorktreeScanner {
    pub home_directory: PathBuf,
    pub safety_guard: SafetyGuard,
    pub sizer: DirectorySizer,
    pub git: GitWorktreeService,
}

#[derive(Clone)]
struct WorktreeCandidate {
    repo: PathBuf,
    common: PathBuf,
    checkout: PathBuf,
    profile: AIClientProfile,
    is_inside_repo: bool,
}

enum CandidateOutcome {
    Item { client_id: String, item: CleanableItem },
    Skipped { client_id: String },
    Ignored,
}

impl RepoWorktreeScanner {
    pub const BADGE_KEY: &'static str = "repoWorktree";
    const MAX_ANCESTOR_LEVELS: usize = 8;
    const MAX_CONCURRENT_WORKERS: usize = 6;
    const MAX_CRAWL_DEPTH: usize = 4;
    const MAX_VISITED_DIRS: usize = 4_000;
    const IGNORED_CRAWL_DIR_NAMES: &'static [&'static str] = &[
        "node_modules",
        "target",
        "dist",
        "build",
        "out",
        "vendor",
        "venv",
        "pods",
        "deriveddata",
        "__pycache__",
        "carthage",
        "bower_components",
    ];

    pub fn generic_profile() -> AIClientProfile {
        AIClientProfile {
            id: "_generic-worktrees".to_string(),
            name: "通用工作树".to_string(),
            symbol_name: "folder".to_string(),
            accent_token: "custom".to_string(),
            description: String::new(),
            protected_summary: String::new(),
            rules: Vec::new(),
            temp_signatures: Vec::new(),
            temp_lock_markers: Vec::new(),
            repo_worktree_paths: Vec::new(),
            project_space_hints: Vec::new(),
            session_index_adapter: None,
            kind: ProfileKind::GenericWorktrees,
        }
    }

    pub fn new(
        home_directory: PathBuf,
        safety_guard: SafetyGuard,
        sizer: DirectorySizer,
        git: GitWorktreeService,
    ) -> Self {
        Self {
            home_directory,
            safety_guard,
            sizer,
            git,
        }
    }

    pub fn platform(&self) -> &dyn PlatformAdapter {
        self.safety_guard.platform()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn scan(
        &self,
        profiles: &[AIClientProfile],
        workspace_hints: &HashSet<String>,
        common_git_dir_hints: &HashSet<PathBuf>,
        repo_roots: &[RepoRoot],
        existing_items: &[CleanableItem],
        exclusions: &ExcludedItemMatcher,
        is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    ) -> RepoWorktreeScanResult {
        if is_cancelled() {
            return RepoWorktreeScanResult::default();
        }
        let mut declarations: Vec<(&AIClientProfile, &str)> = profiles
            .iter()
            .flat_map(|p| {
                p.repo_worktree_paths
                    .iter()
                    .map(move |rel| (p, rel.as_str()))
            })
            .collect();
        declarations.sort_by(|a, b| b.1.len().cmp(&a.1.len()));

        let explicit_roots: Vec<PathBuf> = repo_roots
            .iter()
            .map(|r| PlatformPath::to_path_buf(&self.normalize(&r.path_buf())))
            .filter(|p| {
                self.safety_guard.validate_repo_scan_root(p).is_allowed()
                    && self.is_plain_directory(p)
            })
            .collect();

        let is_windows = self.platform().platform() == PlatformKind::Windows;
        let mut existing_paths = HashSet::new();
        let mut existing_directories = HashSet::new();
        let mut existing_dir_identities: HashSet<WorktreeDirectoryIdentity> = HashSet::new();
        for item in existing_items {
            if is_cancelled() {
                return RepoWorktreeScanResult::default();
            }
            let path = self.normalize(&item.path);
            existing_paths.insert(path.clone());
            if item.is_directory {
                existing_directories.insert(path);
                if is_windows {
                    if let Some(id) = self.git.directory_identity(&item.path) {
                        existing_dir_identities.insert(id);
                    }
                }
            }
            if let Some(ref subpath) = item.worktree_subpath {
                if subpath != "." {
                    let sub = item.path.join(subpath);
                    existing_paths.insert(self.normalize(&sub));
                    if is_windows {
                        if let Some(id) = self.git.directory_identity(&sub) {
                            existing_dir_identities.insert(id);
                        }
                    }
                }
            }
        }
        let folded_paths: HashSet<String> =
            existing_paths.iter().map(|p| p.to_lowercase()).collect();
        let folded_directories: HashSet<String> = existing_directories
            .iter()
            .map(|p| p.to_lowercase())
            .collect();

        let generic = Self::generic_profile();
        let mut seen: HashSet<Vec<u8>> = HashSet::new();
        let mut seen_dir_identities: HashSet<WorktreeDirectoryIdentity> = HashSet::new();
        let mut candidates: Vec<WorktreeCandidate> = Vec::new();

        for common in self.discover_repositories(
            workspace_hints,
            common_git_dir_hints,
            &explicit_roots,
            is_cancelled,
        ) {
            if is_cancelled() {
                break;
            }
            let Some(repo) = common.parent().map(Path::to_path_buf) else {
                continue;
            };
            let case_insensitive = !self.platform().volume_is_case_sensitive(&repo);
            let repo_key = PlatformPath::comparison_key(&self.normalize(&repo), case_insensitive);
            let prior_paths = if case_insensitive {
                &folded_paths
            } else {
                &existing_paths
            };
            let prior_dirs = if case_insensitive {
                &folded_directories
            } else {
                &existing_directories
            };

            for raw_checkout in self.git.enumerate_registered_worktrees(&common, is_cancelled) {
                if is_cancelled() {
                    break;
                }
                let checkout = PlatformPath::to_path_buf(&self.normalize(&raw_checkout));
                let checkout_key =
                    PlatformPath::comparison_key(&self.normalize(&checkout), case_insensitive);
                let repo_prefix = format!("{repo_key}/");
                let is_inside_repo = checkout_key.starts_with(&repo_prefix);
                let relative = if is_inside_repo {
                    &checkout_key[repo_prefix.len()..]
                } else {
                    ""
                };

                let client = declarations.iter().find_map(|(prof, rel_path)| {
                    let prefix = if case_insensitive {
                        format!("{}/", rel_path.to_lowercase())
                    } else {
                        format!("{rel_path}/")
                    };
                    if relative.starts_with(&prefix) {
                        Some((*prof).clone())
                    } else {
                        None
                    }
                });

                let profile = if let Some(c) = client {
                    c
                } else if relative.starts_with(".worktrees/") || !is_inside_repo {
                    generic.clone()
                } else {
                    continue;
                };

                let identity_key = checkout_key.as_bytes().to_vec();
                if seen.contains(&identity_key)
                    || prior_paths.contains(&checkout_key)
                    || exclusions.is_excluded_path(&checkout)
                    || !self.is_plain_directory(&checkout)
                    || !self
                        .safety_guard
                        .validate_built_in_container(&checkout)
                        .is_allowed()
                {
                    continue;
                }
                let mut already_covered = false;
                PlatformPath::for_each_ancestor(&checkout_key, |anc| {
                    if prior_dirs.contains(anc) {
                        already_covered = true;
                    }
                });
                if already_covered {
                    continue;
                }
                if is_windows {
                    if let Some(dir_id) = self.git.directory_identity(&checkout) {
                        if existing_dir_identities.contains(&dir_id)
                            || !seen_dir_identities.insert(dir_id)
                        {
                            continue;
                        }
                    }
                }
                if !seen.insert(identity_key) {
                    continue;
                }
                candidates.push(WorktreeCandidate {
                    repo: repo.clone(),
                    common: common.clone(),
                    checkout,
                    profile,
                    is_inside_repo,
                });
            }
        }

        if candidates.is_empty() || is_cancelled() {
            return RepoWorktreeScanResult::default();
        }

        let outcomes = self.inspect_candidates_concurrently(&candidates, is_cancelled);
        let mut result = RepoWorktreeScanResult {
            items_by_client: HashMap::new(),
            skipped_by_client: HashMap::new(),
            generic_profile: Some(generic),
        };
        for outcome in outcomes {
            match outcome {
                CandidateOutcome::Item { client_id, item } => {
                    result.items_by_client.entry(client_id).or_default().push(item);
                }
                CandidateOutcome::Skipped { client_id } => {
                    *result.skipped_by_client.entry(client_id).or_insert(0) += 1;
                }
                CandidateOutcome::Ignored => {}
            }
        }
        result
    }

    fn inspect_candidates_concurrently(
        &self,
        candidates: &[WorktreeCandidate],
        is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    ) -> Vec<CandidateOutcome> {
        let worker_count = candidates.len().min(Self::MAX_CONCURRENT_WORKERS);
        if worker_count <= 1 {
            return candidates
                .iter()
                .map(|c| self.inspect_candidate(c, is_cancelled))
                .collect();
        }
        let cursor = AtomicUsize::new(0);
        let outcomes: Mutex<Vec<Option<CandidateOutcome>>> =
            Mutex::new((0..candidates.len()).map(|_| None).collect());

        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                scope.spawn(|| {
                    while !is_cancelled() {
                        let idx = cursor.fetch_add(1, Ordering::Relaxed);
                        if idx >= candidates.len() {
                            break;
                        }
                        let outcome = self.inspect_candidate(&candidates[idx], is_cancelled);
                        outcomes.lock().unwrap_or_else(|e| e.into_inner())[idx] = Some(outcome);
                    }
                });
            }
        });

        outcomes
            .into_inner()
            .unwrap_or_else(|e| e.into_inner())
            .into_iter()
            .map(|o| o.unwrap_or(CandidateOutcome::Ignored))
            .collect()
    }

    fn inspect_candidate(
        &self,
        candidate: &WorktreeCandidate,
        is_cancelled: &dyn Fn() -> bool,
    ) -> CandidateOutcome {
        let profile = &candidate.profile;
        let checkout = &candidate.checkout;
        let repo = &candidate.repo;
        let common = &candidate.common;

        if !self
            .safety_guard
            .validate_target_with_profile(checkout, RuleSafetyProfile::RepoWorktree)
            .is_allowed()
        {
            return CandidateOutcome::Skipped {
                client_id: profile.id.clone(),
            };
        }
        let Some(registration) = self.git.inspect_worktree(checkout, false, Some(common)) else {
            return CandidateOutcome::Ignored;
        };
        if registration.is_locked || Self::has_git_lock(&registration, self.platform()) {
            return CandidateOutcome::Skipped {
                client_id: profile.id.clone(),
            };
        }

        let Some(inspection) = self.sizer.inspect(
            checkout,
            InspectOptions {
                safety_guard: Some(&self.safety_guard),
                safety_profile: RuleSafetyProfile::RepoWorktree,
                capture_snapshot: true,
                continue_sizing_when_protected: true,
                descendant_validator: None,
                is_cancelled,
            },
        ) else {
            return CandidateOutcome::Ignored;
        };
        if is_cancelled() {
            return CandidateOutcome::Ignored;
        }

        let protection: Option<SafetyDecision> = if inspection.protected_descendant_reason.is_some()
        {
            Some(SafetyDecision::blocked_key(
                "工作树包含受保护的内容，无法清理。",
                "core.workspace.protectedContents",
            ))
        } else if !candidate.is_inside_repo {
            Some(SafetyDecision::blocked_key(
                "此工作树位于主仓库之外，仅供查看。",
                "core.workspace.externalReadOnly",
            ))
        } else {
            None
        };

        let (registration_snapshot, status) = if protection.is_some() {
            (None, registration)
        } else {
            let has_mod = inspection
                .cleanup_snapshot
                .as_ref()
                .and_then(|s| s.modified_at)
                .is_some();
            if !has_mod {
                return CandidateOutcome::Ignored;
            }
            let Some(snapshot) = FileCleanupSnapshot::capture_cancellable(
                &registration.git_dir_path,
                self.platform(),
                is_cancelled,
            ) else {
                return CandidateOutcome::Ignored;
            };
            let Some(checked) = self.git.inspect_worktree(checkout, true, Some(common)) else {
                return CandidateOutcome::Ignored;
            };
            if checked.is_locked || is_cancelled() {
                return CandidateOutcome::Ignored;
            }
            (Some(snapshot), checked)
        };

        let (note_text, note_key) = Self::guidance(&status);
        let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(checkout));
        let repo_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(repo));

        let mut item = CleanableItem::new(
            &profile.id,
            &profile.name,
            format!("{}-repo-worktrees", profile.id),
            format!("{repo_name} / {name}"),
            &name,
            checkout.clone(),
            ScanCategory::Sessions,
            Some(CleanupRecommendation::ReviewSuggested),
            protection
                .as_ref()
                .and_then(SafetyDecision::block_reason)
                .unwrap_or(note_text),
            inspection.size_bytes,
            inspection.file_count,
            inspection.modified_at,
            true,
        );
        item.requires_individual_selection = true;
        item.session_project_name = Some(repo_name);
        item.source_badge = Some(
            if candidate.is_inside_repo {
                "仓库内 Worktree"
            } else {
                "仓库外"
            }
            .to_string(),
        );
        item.source_badge_key = Some(
            if candidate.is_inside_repo {
                Self::BADGE_KEY
            } else {
                "externalWorktree"
            }
            .to_string(),
        );
        item.project_evidence = Some(SessionProjectEvidence::Reported(self.normalize(repo)));
        item.cleanup_snapshot = if protection.is_none() {
            inspection.cleanup_snapshot
        } else {
            None
        };
        item.safety_note_message = protection
            .as_ref()
            .and_then(SafetyDecision::localized_reason)
            .cloned()
            .or_else(|| Some(LocalizedMessage::new(note_key)));
        item.safety_profile = RuleSafetyProfile::RepoWorktree;
        item.worktree_subpath = Some(".".to_string());
        item.worktree_registration_snapshot = registration_snapshot;

        if let Some(ref prot) = protection {
            if let Some(reason) = prot.block_reason() {
                item.hard_protection_reason = Some(reason.to_string());
                item.hard_protection_message = prot.localized_reason().cloned();
                item.recommendation = CleanupRecommendation::NotRecommended;
            }
        }

        CandidateOutcome::Item {
            client_id: profile.id.clone(),
            item,
        }
    }

    fn discover_repositories(
        &self,
        workspace_hints: &HashSet<String>,
        common_git_dir_hints: &HashSet<PathBuf>,
        repo_roots: &[PathBuf],
        is_cancelled: &dyn Fn() -> bool,
    ) -> Vec<PathBuf> {
        let is_windows = self.platform().platform() == PlatformKind::Windows;
        let mut seen: HashSet<Vec<u8>> = HashSet::new();
        let mut seen_repo_ids: HashSet<WorktreeDirectoryIdentity> = HashSet::new();
        let mut checked_dirs: HashMap<String, bool> = HashMap::new();
        let mut repositories: Vec<PathBuf> = Vec::new();

        let mut insert = |raw_common: &Path, bypass_auto_boundary: bool, dir_cache: &mut HashMap<String, bool>| {
            let common = PlatformPath::to_path_buf(&self.normalize(raw_common));
            let Some(repo) = common.parent().map(Path::to_path_buf) else {
                return;
            };
            let common_name =
                PlatformPath::last_path_component(&PlatformPath::normalize_path(&common));
            if !common_name.eq_ignore_ascii_case(".git") {
                return;
            }
            if !bypass_auto_boundary && self.is_search_boundary(&self.normalize(&repo)) {
                return;
            }
            if !self.is_plain_directory_cached(&common, dir_cache)
                || !self
                    .safety_guard
                    .validate_built_in_container(&repo)
                    .is_allowed()
            {
                return;
            }
            if !matches!(
                self.platform().identity(&common.join("worktrees")),
                Ok(id) if id.kind == FileKind::Directory
            ) {
                return;
            }
            let key = self.path_key(&common).into_bytes();
            if seen.contains(&key) {
                return;
            }
            if is_windows {
                if let Some(dir_id) = self.git.directory_identity(&common) {
                    if !seen_repo_ids.insert(dir_id) {
                        return;
                    }
                }
            }
            if seen.insert(key) {
                repositories.push(common);
            }
        };

        let mut sorted_common: Vec<&PathBuf> = common_git_dir_hints.iter().collect();
        sorted_common.sort();
        for common in sorted_common {
            if is_cancelled() {
                break;
            }
            insert(common, false, &mut checked_dirs);
        }

        let mut sorted_hints: Vec<&String> = workspace_hints.iter().collect();
        sorted_hints.sort();
        for hint in sorted_hints {
            if is_cancelled() {
                break;
            }
            if hint.contains('\0') || !PlatformPath::is_absolute(hint) {
                continue;
            }
            let norm_hint = PlatformPath::normalize(hint);
            let mut current = self.normalize(&PlatformPath::to_path_buf(&norm_hint));
            for _ in 0..Self::MAX_ANCESTOR_LEVELS {
                if is_cancelled() || self.is_search_boundary(&current) {
                    break;
                }
                let path = PlatformPath::to_path_buf(&current);
                if !self.is_plain_directory_cached(&path, &mut checked_dirs)
                    || !self
                        .safety_guard
                        .validate_built_in_container(&path)
                        .is_allowed()
                {
                    break;
                }
                let dot_git = path.join(".git");
                if let Ok(identity) = self.platform().identity(&dot_git) {
                    if identity.kind == FileKind::Directory {
                        insert(&dot_git, false, &mut checked_dirs);
                    } else if identity.kind == FileKind::Regular {
                        if let Some(info) = self.git.inspect_worktree(&path, false, None) {
                            insert(&info.common_git_dir_path, false, &mut checked_dirs);
                        }
                    }
                    break;
                }
                let Some(parent) = PlatformPath::parent(&current) else {
                    break;
                };
                if parent == current {
                    break;
                }
                current = parent;
            }
        }

        // 受控浅层遍历用户显式配置的代码目录（最多向下 4 层、总目录访问上限 4000、遇到 .git 即剪枝）
        let mut visited_dirs = 0usize;
        for root in repo_roots {
            if is_cancelled() || visited_dirs >= Self::MAX_VISITED_DIRS {
                break;
            }
            let Ok(root_identity) = self.platform().identity(root) else {
                continue;
            };
            if root_identity.kind != FileKind::Directory {
                continue;
            }

            let mut queue: Vec<(PathBuf, usize)> = vec![(root.clone(), 0)];
            let mut cursor = 0usize;
            while cursor < queue.len() && !is_cancelled() && visited_dirs < Self::MAX_VISITED_DIRS {
                let (cur_path, depth) = queue[cursor].clone();
                cursor += 1;
                visited_dirs += 1;

                let dot_git = cur_path.join(".git");
                if let Ok(git_id) = self.platform().identity(&dot_git) {
                    if git_id.kind == FileKind::Directory {
                        insert(&dot_git, true, &mut checked_dirs);
                    } else if git_id.kind == FileKind::Regular {
                        if let Some(info) = self.git.inspect_worktree(&cur_path, false, None) {
                            insert(&info.common_git_dir_path, true, &mut checked_dirs);
                        }
                    }
                    continue;
                }

                if depth >= Self::MAX_CRAWL_DEPTH {
                    continue;
                }
                let Ok(children) = self.platform().contents_of_directory(&cur_path) else {
                    continue;
                };
                for child in children {
                    if is_cancelled() {
                        break;
                    }
                    let name =
                        PlatformPath::last_path_component(&PlatformPath::normalize_path(&child));
                    if name.starts_with('.') {
                        continue;
                    }
                    let lower = name.to_lowercase();
                    if Self::IGNORED_CRAWL_DIR_NAMES.contains(&lower.as_str()) {
                        continue;
                    }
                    let Ok(child_id) = self.platform().identity(&child) else {
                        continue;
                    };
                    if child_id.kind != FileKind::Directory
                        || child_id.volume_id != root_identity.volume_id
                        || !self
                            .safety_guard
                            .validate_built_in_container(&child)
                            .is_allowed()
                    {
                        continue;
                    }
                    queue.push((child, depth + 1));
                }
            }
        }

        repositories
    }

    /// 沿祖先链做有界向上探测（最多 8 层），在最近的已验证 Git 根停下（1:1 port of Swift `ProjectSpaceIndex.resolveProjectSpaceID`）。
    pub fn resolve_project_space_id(
        &self,
        raw_path: &str,
        explicit_root_keys: &[String],
        dir_cache: &mut HashMap<String, bool>,
        is_cancelled: &dyn Fn() -> bool,
    ) -> ProjectSpaceResolution {
        if !PlatformPath::is_absolute(raw_path) || raw_path.contains('\0') {
            return ProjectSpaceResolution {
                id: ProjectSpaceID::Unidentified,
                root_path: None,
                is_main_repo: false,
            };
        }
        let normalized_input = PlatformPath::normalize(raw_path);
        let normalized_raw = self.normalize(&PlatformPath::to_path_buf(&normalized_input));
        let mut current = normalized_raw.clone();

        for _ in 0..Self::MAX_ANCESTOR_LEVELS {
            if is_cancelled() {
                break;
            }
            let bypass_boundary = self.is_inside_explicit_repo_root(&current, explicit_root_keys);
            if !bypass_boundary && self.is_search_boundary(&current) {
                break;
            }
            let path = PlatformPath::to_path_buf(&current);
            if !self.is_plain_directory_cached(&path, dir_cache)
                || !self
                    .safety_guard
                    .validate_built_in_container(&path)
                    .is_allowed()
            {
                break;
            }
            let dot_git = path.join(".git");
            if let Ok(identity) = self.platform().identity(&dot_git) {
                if identity.kind == FileKind::Directory {
                    if let Some(main_common) = self.git.inspect_main_repository(&path) {
                        return ProjectSpaceResolution {
                            id: ProjectSpaceID::Git(self.normalize(&main_common)),
                            root_path: Some(current),
                            is_main_repo: true,
                        };
                    }
                } else if identity.kind == FileKind::Regular {
                    if let Some(info) = self.git.inspect_worktree(&path, false, None) {
                        return ProjectSpaceResolution {
                            id: ProjectSpaceID::Git(self.normalize(&info.common_git_dir_path)),
                            root_path: Some(current),
                            is_main_repo: false,
                        };
                    }
                    if let Some(submodule_git_dir) = self.git.inspect_submodule(&path) {
                        return ProjectSpaceResolution {
                            id: ProjectSpaceID::Git(self.normalize(&submodule_git_dir)),
                            root_path: Some(current),
                            is_main_repo: true,
                        };
                    }
                }
                // 遇到未通过校验的 `.git` 立即停下，不越过其向父目录误归属。
                break;
            }
            let Some(parent) = PlatformPath::parent(&current) else {
                break;
            };
            if parent == current {
                break;
            }
            current = parent;
        }

        ProjectSpaceResolution {
            id: ProjectSpaceID::Workspace(normalized_raw.clone()),
            root_path: Some(normalized_raw),
            is_main_repo: false,
        }
    }

    fn is_inside_explicit_repo_root(&self, path: &str, explicit_root_keys: &[String]) -> bool {
        if explicit_root_keys.is_empty() {
            return false;
        }
        let key = PlatformPath::comparison_key(path, self.platform().paths_are_case_insensitive());
        explicit_root_keys
            .iter()
            .any(|root_key| key == *root_key || key.starts_with(&format!("{root_key}/")))
    }

    pub fn is_search_boundary(&self, path: &str) -> bool {
        if PlatformPath::is_root(path) {
            return true;
        }
        let home = self.normalize(&self.home_directory);
        let insensitive = self.platform().paths_are_case_insensitive();
        let key = PlatformPath::comparison_key(path, insensitive);
        let home_key = PlatformPath::comparison_key(&home, insensitive);
        if key == home_key {
            return true;
        }
        if self.platform().platform() == PlatformKind::Windows
            && !PlatformPath::has_windows_drive_prefix(path)
        {
            return true;
        }
        if matches!(
            self.platform().platform(),
            PlatformKind::Macos | PlatformKind::Windows
        ) {
            let home_prefix = format!("{home_key}/");
            if let Some(rest) = key.strip_prefix(&home_prefix) {
                let relative = rest.to_lowercase();
                const SENSITIVE: &[&str] = &[
                    "desktop",
                    "documents",
                    "downloads",
                    "pictures",
                    "movies",
                    "videos",
                    "music",
                    "library",
                    "onedrive",
                    "dropbox",
                    "google drive",
                ];
                if SENSITIVE
                    .iter()
                    .any(|s| relative == *s || relative.starts_with(&format!("{s}/")))
                    || relative.starts_with("onedrive - ")
                {
                    return true;
                }
            }
        }
        false
    }

    fn path_key(&self, path: &Path) -> String {
        PlatformPath::comparison_key(
            &self.normalize(path),
            !self.platform().volume_is_case_sensitive(path),
        )
    }

    pub fn normalize(&self, path: &Path) -> String {
        let norm = PlatformPath::normalize_path(path);
        if self.platform().platform() == PlatformKind::Macos {
            for alias in ["/var", "/tmp"] {
                if norm == alias || norm.starts_with(&format!("{alias}/")) {
                    return format!("/private{norm}");
                }
            }
        }
        norm
    }

    pub fn is_plain_directory(&self, path: &Path) -> bool {
        let mut cache = HashMap::new();
        self.is_plain_directory_cached(path, &mut cache)
    }

    pub fn is_plain_directory_cached(
        &self,
        path: &Path,
        cache: &mut HashMap<String, bool>,
    ) -> bool {
        let norm = self.normalize(path);
        if let Some(&cached) = cache.get(&norm) {
            return cached;
        }
        if PlatformPath::is_root(&norm) {
            return true;
        }
        let Some(parent) = PlatformPath::parent(&norm) else {
            cache.insert(norm, false);
            return false;
        };
        if parent == norm
            || !self.is_plain_directory_cached(&PlatformPath::to_path_buf(&parent), cache)
        {
            cache.insert(norm, false);
            return false;
        }
        let is_dir = matches!(
            self.platform().identity(&PlatformPath::to_path_buf(&norm)),
            Ok(id) if id.kind == FileKind::Directory
        );
        cache.insert(norm, is_dir);
        is_dir
    }

    pub fn has_git_lock(info: &GitWorktreeInfo, platform: &dyn PlatformAdapter) -> bool {
        for name in ["index.lock", "HEAD.lock", "config.worktree.lock", "locked"] {
            match platform.identity(&info.git_dir_path.join(name)) {
                Ok(_) => return true,
                Err(PlatformFileError::NotFound(_)) => continue,
                Err(_) => return true,
            }
        }
        false
    }

    fn guidance(info: &GitWorktreeInfo) -> (&'static str, &'static str) {
        match (info.has_uncommitted_changes, info.has_unmerged_commits) {
            (Some(true), Some(true)) => (
                "当前工作树包含未提交改动，也包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
                "core.workspace.repoDirtyAndUnmerged",
            ),
            (Some(true), _) => (
                "当前工作树包含未提交改动。请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
                "core.workspace.repoUncommittedChanges",
            ),
            (_, Some(true)) => (
                "当前工作树包含无法从任何其他本地分支或本地远程跟踪引用到达的提交。请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
                "core.workspace.repoUnmergedCommits",
            ),
            (Some(false), Some(false)) => (
                "请确认无需保留后再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
                "core.workspace.repoWorktree",
            ),
            _ => (
                "无法通过 Git 核实工作树的改动或提交可达性。请检查工作树内容，再逐条勾选。通过复核后，仅将选中的工作目录及其 Git worktree 登记移入废纸篓。",
                "core.workspace.repoStatusUnknown",
            ),
        }
    }
}

/// Default `WorktreeScanHook` backed by `GitWorktreeService` + `RepoWorktreeScanner`.
pub struct DefaultWorktreeScanHook {
    scanner: RepoWorktreeScanner,
}

impl DefaultWorktreeScanHook {
    pub fn new(
        home_directory: PathBuf,
        safety_guard: SafetyGuard,
        sizer: DirectorySizer,
        git: GitWorktreeService,
    ) -> Self {
        Self {
            scanner: RepoWorktreeScanner::new(home_directory, safety_guard, sizer, git),
        }
    }

    pub fn git(&self) -> &GitWorktreeService {
        &self.scanner.git
    }
}

impl WorktreeScanHook for DefaultWorktreeScanHook {
    fn inspect_worktree(&self, path: &Path, check_dirty_status: bool) -> Option<GitWorktreeInfo> {
        self.scanner
            .git
            .inspect_worktree(path, check_dirty_status, None)
    }

    fn may_contain_git_metadata(&self, path: &Path) -> bool {
        self.scanner.git.may_contain_git_metadata(path)
    }

    fn scan_repo_worktrees(
        &self,
        profiles: &[AIClientProfile],
        workspace_hints: &HashSet<String>,
        common_git_dir_hints: &HashSet<PathBuf>,
        repo_roots: &[RepoRoot],
        existing_items: &[CleanableItem],
        exclusions: &ExcludedItemMatcher,
        is_cancelled: &(dyn Fn() -> bool + Send + Sync),
    ) -> RepoWorktreeScanResult {
        self.scanner.scan(
            profiles,
            workspace_hints,
            common_git_dir_hints,
            repo_roots,
            existing_items,
            exclusions,
            is_cancelled,
        )
    }

    fn build_project_space_index(
        &self,
        items: &[CleanableItem],
        repo_roots: &[RepoRoot],
        profiles: &[AIClientProfile],
        platform: &dyn PlatformAdapter,
        is_cancelled: &dyn Fn() -> bool,
    ) -> ProjectSpaceIndex {
        let ci = platform.paths_are_case_insensitive();
        let explicit_root_keys: Vec<String> = repo_roots
            .iter()
            .filter_map(|root| {
                let p = PlatformPath::to_path_buf(&self.scanner.normalize(&root.path_buf()));
                if self.scanner.safety_guard.validate_repo_scan_root(&p).is_allowed()
                    && self.scanner.is_plain_directory(&p)
                {
                    Some(PlatformPath::comparison_key(&self.scanner.normalize(&p), ci))
                } else {
                    None
                }
            })
            .collect();
        let dir_cache = Mutex::new(HashMap::<String, bool>::new());
        ProjectSpaceIndex::build_from_items(items, profiles, platform, is_cancelled, |raw_path| {
            let mut cache = dir_cache.lock().unwrap_or_else(|e| e.into_inner());
            self.scanner
                .resolve_project_space_id(raw_path, &explicit_root_keys, &mut cache, is_cancelled)
        })
    }
}

/// Default `WorktreeCleanupHook` implementing TrashCleaner's linked Git worktree pre-check and
/// post-trash prune / registration trash cleanup (1:1 port of Swift `TrashCleaner.swift`).
pub struct DefaultWorktreeCleanupHook {
    safety_guard: SafetyGuard,
    git: GitWorktreeService,
}

impl DefaultWorktreeCleanupHook {
    pub fn new(safety_guard: SafetyGuard, git: GitWorktreeService) -> Self {
        Self { safety_guard, git }
    }

    fn resolve_worktree_paths(&self, task_path: &Path, subpath: &str) -> Vec<PathBuf> {
        let platform = self.safety_guard.platform();
        if subpath != "*" && !subpath.ends_with("/*") {
            let target = if subpath == "." || subpath.is_empty() {
                task_path.to_path_buf()
            } else {
                task_path.join(subpath)
            };
            return vec![target];
        }
        let base_subpath = if subpath == "*" {
            ""
        } else {
            &subpath[..subpath.len() - 2]
        };
        let base_path = if base_subpath.is_empty() {
            task_path.to_path_buf()
        } else {
            task_path.join(base_subpath)
        };
        let mut paths = Vec::new();
        if self.git.may_contain_git_metadata(&base_path) {
            paths.push(base_path.clone());
        }
        if !matches!(
            platform.identity(&base_path),
            Ok(id) if id.kind == FileKind::Directory
        ) {
            return paths;
        }
        let Ok(mut children) = platform.contents_of_directory(&base_path) else {
            return paths;
        };
        children.sort_by(|a, b| {
            let la = PlatformPath::last_path_component(&PlatformPath::normalize_path(a));
            let lb = PlatformPath::last_path_component(&PlatformPath::normalize_path(b));
            la.cmp(&lb)
        });
        for child in children {
            let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(&child));
            if name.starts_with('.') {
                continue;
            }
            if !matches!(
                platform.identity(&child),
                Ok(id) if id.kind == FileKind::Directory
            ) {
                continue;
            }
            if self.git.may_contain_git_metadata(&child) {
                paths.push(child);
            }
        }
        paths
    }

    fn trash_verified_registration(
        &self,
        info: &GitWorktreeInfo,
        snapshot: Option<&FileCleanupSnapshot>,
        performer: &dyn TrashPerforming,
    ) -> bool {
        let platform = self.safety_guard.platform();
        let Some(snapshot) = snapshot else {
            return false;
        };
        if !self.git.registration_can_be_trashed(info)
            || !self
                .safety_guard
                .validate_target_recursively_with_options(
                    &info.git_dir_path,
                    false,
                    RuleSafetyProfile::RepoWorktree,
                    &|| false,
                    None,
                    None,
                )
                .is_allowed()
            || snapshot
                .change_reason_detail(&info.git_dir_path, platform)
                .is_some()
            || RepoWorktreeScanner::has_git_lock(info, platform)
            || !self.git.registration_can_be_trashed(info)
        {
            return false;
        }
        performer.trash_item(&info.git_dir_path).is_ok()
    }
}

impl WorktreeCleanupHook for DefaultWorktreeCleanupHook {
    fn pre_check_task_worktree(
        &self,
        _item: &CleanableItem,
        url: &Path,
        subpath: &str,
    ) -> WorktreePreTrashOutcome {
        let candidates = self.resolve_worktree_paths(url, subpath);
        let mut verified = Vec::new();
        for worktree_path in candidates {
            let Some(info) = self.git.inspect_worktree(&worktree_path, false, None) else {
                return WorktreePreTrashOutcome::Failed {
                    reason: "工作树登记已变更，请重新扫描".to_string(),
                    localized: LocalizedMessage::new("core.cleanup.itemModified"),
                };
            };
            if info.is_locked {
                return WorktreePreTrashOutcome::SkipProtected {
                    reason: "Git worktree 已被锁定，请先解除锁定后再清理".to_string(),
                    localized: LocalizedMessage::new("safety.worktree.locked"),
                };
            }
            verified.push(info);
        }
        if verified.is_empty() {
            return WorktreePreTrashOutcome::Failed {
                reason: "工作树登记已变更，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.itemModified"),
            };
        }
        WorktreePreTrashOutcome::Proceed(Box::new(verified))
    }

    fn pre_check_repo_worktree(
        &self,
        item: &CleanableItem,
        url: &Path,
    ) -> WorktreePreTrashOutcome {
        let platform = self.safety_guard.platform();
        let Some(repo_path) = item.project_evidence.as_ref().and_then(|e| e.path()) else {
            return WorktreePreTrashOutcome::Failed {
                reason: "工作树登记已变更，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.itemModified"),
            };
        };
        let Some(ref reg_snapshot) = item.worktree_registration_snapshot else {
            return WorktreePreTrashOutcome::Failed {
                reason: "工作树登记已变更，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.itemModified"),
            };
        };
        let expected_common = PlatformPath::to_path_buf(repo_path).join(".git");
        let Some(info) = self.git.inspect_worktree(url, false, Some(&expected_common)) else {
            return WorktreePreTrashOutcome::Failed {
                reason: "工作树登记已变更，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.itemModified"),
            };
        };
        if info.is_locked || RepoWorktreeScanner::has_git_lock(&info, platform) {
            return WorktreePreTrashOutcome::SkipProtected {
                reason: "检测到活跃的 Git 锁。请等待 Git 操作结束后重新扫描。".to_string(),
                localized: LocalizedMessage::new("safety.worktree.activeGitLock"),
            };
        }
        if let Some(detail) = reg_snapshot.change_reason_detail(&info.git_dir_path, platform) {
            return WorktreePreTrashOutcome::Failed {
                reason: detail.reason,
                localized: detail.localized,
            };
        }
        WorktreePreTrashOutcome::Proceed(Box::new(vec![info]))
    }

    fn post_trash_cleanup(
        &self,
        item: &CleanableItem,
        is_repo_worktree: bool,
        state: Box<dyn Any + Send>,
        performer: &dyn TrashPerforming,
    ) {
        let Ok(verified) = state.downcast::<Vec<GitWorktreeInfo>>() else {
            return;
        };
        for info in *verified {
            let pruned = if is_repo_worktree {
                self.trash_verified_registration(
                    &info,
                    item.worktree_registration_snapshot.as_ref(),
                    performer,
                )
            } else {
                self.git.prune_worktree(&info)
            };
            if !pruned {
                eprintln!(
                    "aicleaner-core: worktree registration cleanup skipped/failed for {}",
                    PlatformPath::normalize_path(&info.worktree_path)
                );
            }
        }
    }
}
