use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::platform::{FileKind, PlatformAdapter, PlatformKind};
use crate::process::ProcessLaunching;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CommandProbeOutcome {
    Found,
    FoundOutsidePath,
    NotFound,
    Unavailable,
}

/// 只读命令存在性探测（1:1 port of Swift `CommandProbe`）。
/// 唯一允许 spawn 的是 `/usr/bin/env which -- <cmd>`（POSIX）或 `%SystemRoot%\System32\where.exe <cmd>`（Windows），
/// 固定 argv、绝不经 shell。`which` 没找到时查硬编码候选目录白名单（只做 `identity`，不执行任何文件）。
pub struct CommandProbe;

impl CommandProbe {
    pub const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
    pub const OUTPUT_LIMIT: usize = 4 * 1024;
    pub const MAX_CONCURRENCY: usize = 8;
    pub const DEFAULT_BUDGET: Duration = Duration::from_secs(10);

    const DEFAULT_POSIX_PATH: &'static str = "/usr/bin:/bin:/usr/sbin:/sbin";
    const DEFAULT_WINDOWS_PATHEXT: &'static str = ".COM;.EXE;.BAT;.CMD";
    const WINDOWS_PATHEXT: &'static [&'static str] = &[".COM", ".EXE", ".BAT", ".CMD"];

    pub fn probe_environment(platform: &dyn PlatformAdapter) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        match platform.platform() {
            PlatformKind::Macos | PlatformKind::Linux => {
                let path = platform
                    .environment_variable("PATH")
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| Self::DEFAULT_POSIX_PATH.to_string());
                env.insert("PATH".to_string(), path);
                env.insert("LANG".to_string(), "en_US.UTF-8".to_string());
            }
            PlatformKind::Windows => {
                let sys_root = platform
                    .environment_variable("SystemRoot")
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| "C:\\Windows".to_string());
                let pathext = platform
                    .environment_variable("PATHEXT")
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| Self::DEFAULT_WINDOWS_PATHEXT.to_string());
                env.insert("SystemRoot".to_string(), sys_root);
                env.insert("PATHEXT".to_string(), pathext);
                for key in ["COMSPEC", "PATH", "TEMP", "TMP", "USERPROFILE"] {
                    if let Some(val) = platform.environment_variable(key) {
                        if !val.is_empty() {
                            env.insert(key.to_string(), val);
                        }
                    }
                }
            }
        }
        env
    }

    pub fn is_valid_command_name(command: &str) -> bool {
        let bytes = command.as_bytes();
        if bytes.is_empty() || bytes.len() > 128 {
            return false;
        }
        if command == "." || command == ".." || bytes[0] == b'-' {
            return false;
        }
        bytes.iter().all(|&b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'@' | b'-')
        })
    }

    pub fn probe(
        command: &str,
        platform: &dyn PlatformAdapter,
        launcher: &dyn ProcessLaunching,
        timeout: Duration,
    ) -> CommandProbeOutcome {
        if !Self::is_valid_command_name(command) {
            return CommandProbeOutcome::NotFound;
        }

        let (executable, arguments): (PathBuf, Vec<String>) = match platform.platform() {
            PlatformKind::Windows => {
                let sys_root = platform
                    .environment_variable("SystemRoot")
                    .unwrap_or_else(|| "C:\\Windows".to_string());
                (
                    PathBuf::from(format!("{sys_root}\\System32\\where.exe")),
                    vec![command.to_string()],
                )
            }
            PlatformKind::Macos | PlatformKind::Linux => (
                PathBuf::from("/usr/bin/env"),
                vec!["which".to_string(), "--".to_string(), command.to_string()],
            ),
        };

        let env = Self::probe_environment(platform);
        let Some(result) = launcher.run(
            &executable,
            &arguments,
            &env,
            timeout,
            Self::OUTPUT_LIMIT,
        ) else {
            return CommandProbeOutcome::Unavailable;
        };
        if result.timed_out {
            return CommandProbeOutcome::Unavailable;
        }
        if result.succeeded() && !result.standard_output.trim().is_empty() {
            return CommandProbeOutcome::Found;
        }
        if Self::exists_in_candidate_directories(command, platform) {
            CommandProbeOutcome::FoundOutsidePath
        } else {
            CommandProbeOutcome::NotFound
        }
    }

    /// 按命令名去重、并发上限 `MAX_CONCURRENCY`、总预算 `budget`。超预算的命令不出现在结果里，且绝不阻塞超过 `budget`。
    pub fn probe_all(
        commands: &HashSet<String>,
        platform: &Arc<dyn PlatformAdapter>,
        launcher: &Arc<dyn ProcessLaunching>,
        budget: Duration,
    ) -> HashMap<String, CommandProbeOutcome> {
        let mut sorted: Vec<String> = commands.iter().cloned().collect();
        sorted.sort();
        if sorted.is_empty() || budget.is_zero() {
            return HashMap::new();
        }

        struct ProbeState {
            results: HashMap<String, CommandProbeOutcome>,
            remaining_workers: usize,
        }

        let worker_count = Self::MAX_CONCURRENCY.min(sorted.len()).max(1);
        let shared = Arc::new((
            Mutex::new(ProbeState {
                results: HashMap::new(),
                remaining_workers: worker_count,
            }),
            Condvar::new(),
        ));
        let queue = Arc::new(Mutex::new(sorted.into_iter()));
        let expired = Arc::new(AtomicBool::new(false));
        let deadline = Instant::now() + budget;

        for _ in 0..worker_count {
            let platform = Arc::clone(platform);
            let launcher = Arc::clone(launcher);
            let queue = Arc::clone(&queue);
            let shared = Arc::clone(&shared);
            let expired = Arc::clone(&expired);
            std::thread::spawn(move || {
                loop {
                    if expired.load(Ordering::Acquire) {
                        break;
                    }
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    let remaining = deadline.saturating_duration_since(now);
                    let next_cmd = {
                        let mut guard = queue.lock().unwrap_or_else(|e| e.into_inner());
                        guard.next()
                    };
                    let Some(command) = next_cmd else {
                        break;
                    };
                    let outcome = Self::probe(
                        &command,
                        platform.as_ref(),
                        launcher.as_ref(),
                        Self::PROBE_TIMEOUT.min(remaining),
                    );
                    if expired.load(Ordering::Acquire) {
                        break;
                    }
                    let (lock, _) = &*shared;
                    let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                    if !expired.load(Ordering::Acquire) {
                        state.results.insert(command, outcome);
                    }
                }
                let (lock, cvar) = &*shared;
                let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
                state.remaining_workers = state.remaining_workers.saturating_sub(1);
                if state.remaining_workers == 0 {
                    cvar.notify_all();
                }
            });
        }

        let (lock, cvar) = &*shared;
        let mut state = lock.lock().unwrap_or_else(|e| e.into_inner());
        while state.remaining_workers > 0 {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let wait_for = deadline.saturating_duration_since(now);
            let (next_state, timeout_res) = cvar
                .wait_timeout(state, wait_for)
                .unwrap_or_else(|e| e.into_inner());
            state = next_state;
            if timeout_res.timed_out() {
                break;
            }
        }
        expired.store(true, Ordering::Release);
        state.results.clone()
    }

    /// 硬编码候选目录。`~` 用 `platform.home_directory()` 展开。
    pub fn candidate_directories(platform: &dyn PlatformAdapter) -> Vec<PathBuf> {
        let home = platform.home_directory();
        let expand = |raw: &str| -> PathBuf {
            if let Some(rest) = raw.strip_prefix("~/") {
                home.join(rest)
            } else {
                PathBuf::from(raw)
            }
        };
        match platform.platform() {
            PlatformKind::Macos => [
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "~/.cargo/bin",
                "~/.local/bin",
                "~/.npm-global/bin",
                "~/.bun/bin",
                "~/go/bin",
                "/opt/local/bin",
            ]
            .iter()
            .map(|s| expand(s))
            .collect(),
            PlatformKind::Linux => [
                "/usr/local/bin",
                "/usr/bin",
                "~/.local/bin",
                "~/.cargo/bin",
                "~/.npm-global/bin",
                "~/.bun/bin",
                "~/go/bin",
                "/snap/bin",
            ]
            .iter()
            .map(|s| expand(s))
            .collect(),
            PlatformKind::Windows => {
                let mut dirs = Vec::new();
                let mut push_unique = |path: PathBuf| {
                    if !dirs.iter().any(|existing: &PathBuf| {
                        existing
                            .to_string_lossy()
                            .eq_ignore_ascii_case(&path.to_string_lossy())
                    }) {
                        dirs.push(path);
                    }
                };
                if let Some(app_data) = platform.environment_variable("APPDATA") {
                    if !app_data.trim().is_empty() {
                        push_unique(PathBuf::from(format!("{app_data}\\npm")));
                    }
                }
                if let Some(pf) = platform.environment_variable("ProgramFiles") {
                    if !pf.trim().is_empty() {
                        push_unique(PathBuf::from(format!("{pf}\\nodejs")));
                    }
                } else {
                    push_unique(PathBuf::from(r"C:\Program Files\nodejs"));
                }
                if let Some(pnpm_home) = platform.environment_variable("PNPM_HOME") {
                    if !pnpm_home.trim().is_empty() {
                        push_unique(PathBuf::from(pnpm_home));
                    }
                }
                if let Some(local_app_data) = platform.environment_variable("LOCALAPPDATA") {
                    if !local_app_data.trim().is_empty() {
                        push_unique(PathBuf::from(format!("{local_app_data}\\Programs\\nodejs")));
                        push_unique(PathBuf::from(format!("{local_app_data}\\pnpm")));
                        push_unique(PathBuf::from(format!(
                            "{local_app_data}\\Microsoft\\WinGet\\Links"
                        )));
                        push_unique(PathBuf::from(format!(
                            "{local_app_data}\\Microsoft\\WindowsApps"
                        )));
                        push_unique(PathBuf::from(format!("{local_app_data}\\Programs")));
                    }
                }
                push_unique(home.join(".local/bin"));
                push_unique(home.join(".cargo/bin"));
                push_unique(home.join(".bun/bin"));
                push_unique(home.join(".volta/bin"));
                push_unique(home.join("go/bin"));
                push_unique(home.join("scoop/shims"));
                dirs
            }
        }
    }

    pub fn exists_in_candidate_directories(
        command: &str,
        platform: &dyn PlatformAdapter,
    ) -> bool {
        let names: Vec<String> = if platform.platform() == PlatformKind::Windows {
            let lower = command.to_ascii_lowercase();
            let has_known_ext = Self::WINDOWS_PATHEXT
                .iter()
                .any(|ext| lower.ends_with(&ext.to_ascii_lowercase()));
            if has_known_ext {
                vec![command.to_string()]
            } else {
                let mut v = vec![command.to_string()];
                for ext in Self::WINDOWS_PATHEXT {
                    v.push(format!("{command}{}", ext.to_ascii_lowercase()));
                }
                v
            }
        } else {
            vec![command.to_string()]
        };

        for dir in Self::candidate_directories(platform) {
            for name in &names {
                let candidate = dir.join(name);
                if Self::is_regular_executable_file(&candidate, platform) {
                    return true;
                }
            }
        }
        false
    }

    /// 检查路径是否为常规文件、有效符号链接（如 Homebrew `/opt/homebrew/bin/npx`）
    /// 或 Windows App Execution Alias（`IO_REPARSE_TAG_APPEXECLINK = 0x8000001B`）。
    /// 拒绝目录、悬空链接与特殊节点，且绝不执行目标文件。
    pub fn is_regular_executable_file(path: &Path, platform: &dyn PlatformAdapter) -> bool {
        const IO_REPARSE_TAG_APPEXECLINK: u32 = 0x8000_001B;
        let Ok(identity) = platform.identity(path) else {
            return false;
        };
        if identity.kind == FileKind::Regular {
            return true;
        }
        if platform.platform() == PlatformKind::Windows
            && matches!(
                identity.kind,
                FileKind::ReparsePoint {
                    tag: IO_REPARSE_TAG_APPEXECLINK
                }
            )
        {
            return true;
        }
        if identity.kind == FileKind::Symlink {
            let resolved = platform.resolve_symlinks(path);
            return matches!(platform.identity(&resolved), Ok(id) if id.kind == FileKind::Regular);
        }
        false
    }
}
