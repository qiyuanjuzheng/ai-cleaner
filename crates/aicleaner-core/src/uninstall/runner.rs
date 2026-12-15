use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::models::{LocalizedMessage, LocalizedParam};
use crate::platform::{
    FileKind, HostPlatformAdapter, PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath,
    Principal,
};
use crate::process::{ProcessLaunching, SystemProcessLauncher};
use crate::uninstall::install_catalog::{
    is_valid_package_name_for_manager, BrewPackageKind, InstallPackageSpec, PackageManagerKind,
};
use crate::utilities::CoreTextCompare;

// MARK: - Running Process Detection

/// 列出当前运行进程的可执行路径或进程名，用于卸载前阻断「仍在运行」的客户端（1:1 port of Swift `RunningProcessListing`）。
pub trait RunningProcessListing: Send + Sync {
    fn running_executables(&self) -> Vec<String>;
}

#[derive(Clone)]
pub struct SystemRunningProcessLister {
    platform: PlatformKind,
    launcher: Arc<dyn ProcessLaunching>,
}

impl SystemRunningProcessLister {
    pub fn new(platform: PlatformKind, launcher: Option<Arc<dyn ProcessLaunching>>) -> Self {
        Self {
            platform,
            launcher: launcher.unwrap_or_else(|| Arc::new(SystemProcessLauncher::new())),
        }
    }

    pub fn for_host() -> Self {
        Self::new(HostPlatformAdapter::new().platform(), None)
    }

    /// Reads full executable paths (`/proc/<pid>/exe`) and untruncated `argv[0]` (`/proc/<pid>/cmdline`)
    /// from a Linux procfs root so names longer than 15 chars (`TASK_COMM_LEN - 1`) and full install paths match.
    pub fn linux_proc_executables(proc_root: &Path) -> Vec<String> {
        let Ok(entries) = fs::read_dir(proc_root) else {
            return Vec::new();
        };
        let mut results = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(pid_name) = name.to_str() else {
                continue;
            };
            if pid_name.is_empty()
                || pid_name.starts_with('.')
                || !pid_name.bytes().all(|b| b.is_ascii_digit())
            {
                continue;
            }
            let pid_dir = entry.path();
            if let Ok(target) = fs::read_link(pid_dir.join("exe")) {
                let raw = target.to_string_lossy();
                let cleaned = raw.strip_suffix(" (deleted)").unwrap_or(&raw);
                if !cleaned.is_empty() {
                    results.push(cleaned.to_string());
                }
            }
            if let Ok(data) = fs::read(pid_dir.join("cmdline")) {
                if let Some(first_chunk) = data.split(|&b| b == 0).find(|c| !c.is_empty()) {
                    let argv0 = String::from_utf8_lossy(first_chunk).trim().to_string();
                    if !argv0.is_empty() {
                        results.push(argv0);
                    }
                }
            }
        }
        results
    }

    pub fn extract_executable_tokens(command_lines: &[String]) -> Vec<String> {
        command_lines
            .iter()
            .filter_map(|line| {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    return None;
                }
                match trimmed.find(char::is_whitespace) {
                    Some(idx) => Some(trimmed[..idx].to_string()),
                    None => Some(trimmed.to_string()),
                }
            })
            .collect()
    }

    fn parse_tasklist_csv_row(line: &str) -> Option<(String, Option<u32>)> {
        let rest = line.strip_prefix('"')?;
        let end = rest.find('"')?;
        let image_name = rest[..end].to_string();
        let after_image = rest[end + 1..].strip_prefix(",\"");
        let pid = after_image.and_then(|s| {
            let pid_end = s.find('"')?;
            s[..pid_end].trim().parse::<u32>().ok()
        });
        Some((image_name, pid))
    }

    fn lines(&self, executable: &str, arguments: &[&str]) -> Vec<String> {
        let mut env = BTreeMap::new();
        if self.platform == PlatformKind::Windows {
            let host = HostPlatformAdapter::new();
            let system_root = host
                .environment_variable("SystemRoot")
                .or_else(|| host.environment_variable("WINDIR"))
                .unwrap_or_else(|| r"C:\Windows".to_string());
            env.insert(
                "PATH".to_string(),
                format!(r"{system_root}\System32;{system_root}"),
            );
            env.insert("SystemRoot".to_string(), system_root.clone());
            env.insert("WINDIR".to_string(), system_root.clone());
            env.insert(
                "COMSPEC".to_string(),
                format!(r"{system_root}\System32\cmd.exe"),
            );
        } else {
            env.insert(
                "PATH".to_string(),
                "/usr/bin:/bin:/usr/sbin:/sbin".to_string(),
            );
            env.insert("LANG".to_string(), "en_US.UTF-8".to_string());
        }

        let args: Vec<String> = arguments.iter().map(|s| (*s).to_string()).collect();
        let Some(result) = self.launcher.run(
            Path::new(executable),
            &args,
            &env,
            Duration::from_secs(10),
            4_000_000,
        ) else {
            return Vec::new();
        };
        if !result.succeeded() {
            return Vec::new();
        }
        result
            .standard_output
            .lines()
            .map(|l| l.trim_matches([' ', '\t', '\r']).to_string())
            .filter(|l| !l.is_empty())
            .collect()
    }
}

impl RunningProcessListing for SystemRunningProcessLister {
    fn running_executables(&self) -> Vec<String> {
        match self.platform {
            PlatformKind::Macos => self.lines("/bin/ps", &["-axo", "comm="]),
            PlatformKind::Linux => {
                let proc_entries = Self::linux_proc_executables(Path::new("/proc"));
                if !proc_entries.is_empty() {
                    return proc_entries;
                }
                let raw = self.lines("/bin/ps", &["-eo", "args="]);
                Self::extract_executable_tokens(&raw)
            }
            PlatformKind::Windows => {
                let host = HostPlatformAdapter::new();
                let root = host
                    .environment_variable("SystemRoot")
                    .or_else(|| host.environment_variable("WINDIR"))
                    .unwrap_or_else(|| r"C:\Windows".to_string());
                let exe = format!(r"{root}\System32\tasklist.exe");
                self.lines(&exe, &["/FO", "CSV", "/NH"])
                    .into_iter()
                    .filter_map(|line| {
                        let (image_name, pid) = Self::parse_tasklist_csv_row(&line)?;
                        #[cfg(windows)]
                        if let Some(pid) = pid {
                            if let Some(full_path) =
                                crate::platform::windows::query_process_image_path(pid)
                            {
                                return Some(full_path);
                            }
                        }
                        #[cfg(not(windows))]
                        let _ = pid;
                        Some(image_name)
                    })
                    .collect()
            }
        }
    }
}

/// 运行中检测的匹配规则（纯函数，1:1 port of Swift `RunningProcessMatcher`）。
pub struct RunningProcessMatcher;

impl RunningProcessMatcher {
    pub fn first_match(
        executables: &[String],
        app_paths: &[PathBuf],
        process_names: &[String],
        case_insensitive: bool,
        excluded_app_paths: &[PathBuf],
    ) -> Option<String> {
        let fold = |v: &str| -> String {
            if case_insensitive {
                v.to_lowercase()
            } else {
                v.to_string()
            }
        };
        let app_prefixes: Vec<String> = app_paths
            .iter()
            .map(|p| format!("{}/", fold(&PlatformPath::normalize_path(p))))
            .collect();
        let excluded_prefixes: Vec<String> = excluded_app_paths
            .iter()
            .map(|p| format!("{}/", fold(&PlatformPath::normalize_path(p))))
            .collect();
        let names: HashSet<String> = process_names
            .iter()
            .map(|n| {
                let mut folded = fold(n);
                if folded.to_ascii_lowercase().ends_with(".exe") {
                    folded.truncate(folded.len() - 4);
                }
                folded
            })
            .collect();

        for executable in executables {
            let normalized = fold(&PlatformPath::normalize(executable));
            if app_prefixes.iter().any(|p| normalized.starts_with(p)) {
                return Some(executable.clone());
            }
            if excluded_prefixes.iter().any(|p| normalized.starts_with(p)) {
                continue;
            }
            if app_paths.is_empty() && normalized.to_lowercase().contains(".app/contents/") {
                continue;
            }
            let mut name = normalized
                .rsplit('/')
                .next()
                .unwrap_or(&normalized)
                .to_string();
            if name.ends_with(".exe") {
                name.truncate(name.len() - 4);
            }
            if names.contains(&name) {
                return Some(executable.clone());
            }
        }
        None
    }
}

// MARK: - Package Manager Runner

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PackageInstallState {
    Installed,
    NotInstalled,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PackageUninstallStep {
    pub manager: PackageManagerKind,
    pub name: String,
    pub brew_kind: Option<BrewPackageKind>,
    pub executable: PathBuf,
    pub arguments: Vec<String>,
}

impl PackageUninstallStep {
    /// 用于界面展示的命令行（仅展示，从不交给 shell 执行）。
    pub fn command_line(&self) -> String {
        let exec_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(
            &self.executable,
        ))
        .to_lowercase();
        let displayed_args: &[String] = if exec_name == "node.exe" {
            if let Some(first) = self.arguments.first() {
                let lower = first.to_lowercase();
                if lower.ends_with(".js") || lower.ends_with(".cjs") || lower.ends_with(".mjs") {
                    &self.arguments[1..]
                } else {
                    &self.arguments
                }
            } else {
                &self.arguments
            }
        } else if exec_name == "powershell.exe"
            && self.arguments.len() >= 6
            && self.arguments[4].eq_ignore_ascii_case("-File")
        {
            &self.arguments[6..]
        } else {
            &self.arguments
        };
        let mut parts = Vec::with_capacity(displayed_args.len() + 1);
        parts.push(self.manager.as_str().to_string());
        parts.extend(displayed_args.iter().cloned());
        parts.join(" ")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PackageStepOutcome {
    pub success: bool,
    pub message: String,
    pub message_detail: Option<LocalizedMessage>,
}

/// 受控的包管理器执行器：封闭的管理器枚举 + 固定 argv 模板 + 严格包名校验（1:1 port of Swift `PackageManagerRunner`）。
#[derive(Clone)]
pub struct PackageManagerRunner {
    platform: Arc<dyn PlatformAdapter>,
    launcher: Arc<dyn ProcessLaunching>,
    search_directories_override: Option<Vec<PathBuf>>,
}

impl PackageManagerRunner {
    pub const DETECTION_TIMEOUT: Duration = Duration::from_secs(20);
    pub const UNINSTALL_TIMEOUT: Duration = Duration::from_secs(60);
    const OUTPUT_LIMIT: usize = 64 * 1024;

    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        launcher: Option<Arc<dyn ProcessLaunching>>,
        search_directories: Option<Vec<PathBuf>>,
    ) -> Self {
        Self {
            platform,
            launcher: launcher.unwrap_or_else(|| Arc::new(SystemProcessLauncher::new())),
            search_directories_override: search_directories,
        }
    }

    pub fn detect_arguments(package: &InstallPackageSpec) -> Vec<String> {
        let name = package.name.clone();
        match package.manager {
            PackageManagerKind::Npm => vec![
                "ls".into(),
                "-g".into(),
                "--depth=0".into(),
                "--json".into(),
                name,
            ],
            PackageManagerKind::Pnpm => {
                vec!["ls".into(), "-g".into(), "--depth=0".into(), "--json".into()]
            }
            PackageManagerKind::Yarn => vec!["global".into(), "list".into(), "--depth=0".into()],
            PackageManagerKind::Bun => vec!["pm".into(), "ls".into(), "-g".into()],
            PackageManagerKind::Brew => vec![
                "list".into(),
                format!(
                    "--{}",
                    package
                        .brew_kind
                        .map(BrewPackageKind::as_str)
                        .unwrap_or("formula")
                ),
                "--versions".into(),
                name,
            ],
            PackageManagerKind::Pipx => vec!["list".into(), "--short".into()],
            PackageManagerKind::Uv => vec!["tool".into(), "list".into()],
            PackageManagerKind::Winget => vec![
                "list".into(),
                "--exact".into(),
                "--id".into(),
                name,
                "--accept-source-agreements".into(),
                "--disable-interactivity".into(),
            ],
            PackageManagerKind::Scoop => vec!["list".into(), name],
        }
    }

    pub fn uninstall_arguments(package: &InstallPackageSpec) -> Vec<String> {
        let name = package.name.clone();
        match package.manager {
            PackageManagerKind::Npm => vec!["uninstall".into(), "-g".into(), name],
            PackageManagerKind::Pnpm => vec!["remove".into(), "-g".into(), name],
            PackageManagerKind::Yarn => vec!["global".into(), "remove".into(), name],
            PackageManagerKind::Bun => vec!["remove".into(), "-g".into(), name],
            PackageManagerKind::Brew => vec![
                "uninstall".into(),
                format!(
                    "--{}",
                    package
                        .brew_kind
                        .map(BrewPackageKind::as_str)
                        .unwrap_or("formula")
                ),
                name,
            ],
            PackageManagerKind::Pipx => vec!["uninstall".into(), name],
            PackageManagerKind::Uv => vec!["tool".into(), "uninstall".into(), name],
            PackageManagerKind::Winget => vec![
                "uninstall".into(),
                "--exact".into(),
                "--id".into(),
                name,
                "--silent".into(),
                "--disable-interactivity".into(),
                "--accept-source-agreements".into(),
            ],
            PackageManagerKind::Scoop => vec!["uninstall".into(), name],
        }
    }

    pub fn output_mentions(output: &str, package: &InstallPackageSpec) -> bool {
        let name = &package.name;
        match package.manager {
            PackageManagerKind::Npm => {
                let Ok(Value::Object(root)) = serde_json::from_str::<Value>(output) else {
                    return false;
                };
                root.get("dependencies")
                    .and_then(Value::as_object)
                    .is_some_and(|deps| deps.contains_key(name))
            }
            PackageManagerKind::Pnpm => {
                let Ok(parsed) = serde_json::from_str::<Value>(output) else {
                    return false;
                };
                match parsed {
                    Value::Array(list) => list.iter().any(|item| {
                        item.as_object()
                            .and_then(|obj| obj.get("dependencies"))
                            .and_then(Value::as_object)
                            .is_some_and(|deps| deps.contains_key(name))
                    }),
                    Value::Object(root) => root
                        .get("dependencies")
                        .and_then(Value::as_object)
                        .is_some_and(|deps| deps.contains_key(name)),
                    _ => false,
                }
            }
            PackageManagerKind::Yarn => {
                let quoted_prefix = format!("\"{name}@");
                output.lines().any(|line| {
                    let mut offset = 0usize;
                    while let Some(pos) = line[offset..].find(&quoted_prefix) {
                        let abs_start = offset + pos;
                        let valid_start = abs_start == 0
                            || line[..abs_start]
                                .chars()
                                .next_back()
                                .is_some_and(char::is_whitespace);
                        let after_prefix = abs_start + quoted_prefix.len();
                        if valid_start {
                            if let Some(close_rel) = line[after_prefix..].find('"') {
                                if close_rel > 0 {
                                    return true;
                                }
                            }
                        }
                        offset = after_prefix;
                    }
                    false
                })
            }
            PackageManagerKind::Bun => {
                let target_prefix = format!("{name}@");
                let trim_chars = |c: char| {
                    matches!(
                        c,
                        ' ' | '\t' | '├' | '└' | '─' | '│' | '|' | '+' | '\\' | '-'
                    )
                };
                output.lines().any(|line| {
                    let trimmed = line.trim_matches(trim_chars);
                    trimmed.starts_with(&target_prefix) && trimmed.len() > target_prefix.len()
                })
            }
            PackageManagerKind::Brew => !output.trim().is_empty(),
            PackageManagerKind::Pipx | PackageManagerKind::Uv => output
                .lines()
                .any(|line| line.split_whitespace().next() == Some(name.as_str())),
            PackageManagerKind::Winget => output.lines().any(|line| {
                line.split_whitespace()
                    .any(|token| token.eq_ignore_ascii_case(name))
            }),
            PackageManagerKind::Scoop => output.lines().any(|line| {
                line.split_whitespace()
                    .next()
                    .is_some_and(|token| token.eq_ignore_ascii_case(name))
            }),
        }
    }

    /// 固定的候选 bin 目录（不读取 PATH，避免被环境篡改）。
    pub fn search_directories(&self) -> Vec<PathBuf> {
        if let Some(ref dirs) = self.search_directories_override {
            return dirs.clone();
        }
        let home = self.platform.home_directory();
        if self.platform.platform() == PlatformKind::Windows {
            let mut directories: Vec<PathBuf> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            let mut append_unique = |path: PathBuf| {
                let key = PlatformPath::comparison_key(&PlatformPath::normalize_path(&path), true);
                if seen.insert(key) {
                    directories.push(path);
                }
            };
            if let Some(pf) = self
                .platform
                .environment_variable("ProgramFiles")
                .filter(|s| !s.is_empty())
            {
                append_unique(PathBuf::from(&pf).join("nodejs"));
                append_unique(PathBuf::from(&pf).join("Yarn").join("bin"));
            } else {
                append_unique(PathBuf::from(r"C:\Program Files\nodejs"));
                append_unique(PathBuf::from(r"C:\Program Files\Yarn\bin"));
            }
            if let Some(pf86) = self
                .platform
                .environment_variable("ProgramFiles(x86)")
                .filter(|s| !s.is_empty())
            {
                append_unique(PathBuf::from(pf86).join("Yarn").join("bin"));
            }
            if let Some(pnpm_home) = self
                .platform
                .environment_variable("PNPM_HOME")
                .filter(|s| !s.is_empty())
            {
                append_unique(PathBuf::from(pnpm_home));
            }
            if let Some(nvm_symlink) = self
                .platform
                .environment_variable("NVM_SYMLINK")
                .filter(|s| !s.is_empty())
            {
                append_unique(PathBuf::from(nvm_symlink));
            }
            let local_app_data = self.platform.resolve(PathPlaceholder::LocalAppData);
            if let Some(ref lad) = local_app_data {
                append_unique(lad.join("Programs").join("nodejs"));
                append_unique(lad.join("pnpm"));
                append_unique(lad.join("Yarn").join("bin"));
                append_unique(lad.join("Microsoft").join("WinGet").join("Links"));
                append_unique(lad.join("Microsoft").join("WindowsApps"));
            }
            let app_data = self.platform.resolve(PathPlaceholder::AppData);
            if let Some(ref ad) = app_data {
                append_unique(ad.join("npm"));
            }
            for rel in [
                ".bun/bin",
                ".local/bin",
                ".cargo/bin",
                ".volta/bin",
                "scoop/shims",
            ] {
                append_unique(home.join(rel));
            }
            append_unique(PathBuf::from(r"C:\ProgramData\chocolatey\bin"));
            for python_base in [
                local_app_data.as_ref().map(|d| d.join("Programs").join("Python")),
                app_data.as_ref().map(|d| d.join("Python")),
            ]
            .into_iter()
            .flatten()
            {
                if let Ok(mut versions) = self.platform.contents_of_directory(&python_base) {
                    versions.sort_by(|a, b| {
                        let la = PlatformPath::last_path_component(&PlatformPath::normalize_path(a));
                        let lb = PlatformPath::last_path_component(&PlatformPath::normalize_path(b));
                        CoreTextCompare::natural_cmp(&lb, &la)
                    });
                    for ver in versions {
                        append_unique(ver.join("Scripts"));
                    }
                }
            }
            return directories;
        }

        let mut directories: Vec<PathBuf> = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/home/linuxbrew/.linuxbrew/bin",
            "/usr/bin",
        ]
        .iter()
        .map(PathBuf::from)
        .collect();
        for rel in [
            ".volta/bin",
            ".bun/bin",
            ".local/bin",
            ".npm-global/bin",
            ".local/share/pnpm",
            "Library/pnpm",
            ".cargo/bin",
        ] {
            directories.push(home.join(rel));
        }
        let nvm_versions = home.join(".nvm/versions/node");
        if let Ok(mut versions) = self.platform.contents_of_directory(&nvm_versions) {
            versions.sort_by(|a, b| {
                let la = PlatformPath::last_path_component(&PlatformPath::normalize_path(a));
                let lb = PlatformPath::last_path_component(&PlatformPath::normalize_path(b));
                CoreTextCompare::natural_cmp(&lb, &la)
            });
            for v in versions {
                directories.push(v.join("bin"));
            }
        }
        directories
    }

    pub fn resolve_executable(&self, manager: PackageManagerKind) -> Option<PathBuf> {
        let (exec, leading) = self.resolve_command(manager)?;
        if leading.is_empty() {
            Some(exec)
        } else {
            None
        }
    }

    pub(crate) fn resolve_command(&self, manager: PackageManagerKind) -> Option<(PathBuf, Vec<String>)> {
        let directories = self.search_directories();
        if self.platform.platform() == PlatformKind::Windows {
            if manager == PackageManagerKind::Brew {
                return None;
            }
            if manager == PackageManagerKind::Scoop {
                return self.resolve_windows_scoop_command(&directories);
            }
            let exe_name = format!("{}.exe", manager.as_str());
            for dir in &directories {
                let cand = dir.join(&exe_name);
                if self.is_trusted_executable_entry(&cand, manager == PackageManagerKind::Winget) {
                    return Some((cand, Vec::new()));
                }
            }
            let script_rel_paths = Self::windows_script_relative_paths(manager);
            if script_rel_paths.is_empty() {
                return None;
            }
            let node_exe = self.resolve_windows_node_executable(&directories)?;
            for dir in &directories {
                for rel in script_rel_paths {
                    let script_path = dir.join(rel);
                    if self.is_trusted_regular_file(&script_path) {
                        return Some((node_exe, vec![PlatformPath::file_system_path(&script_path)]));
                    }
                }
            }
            return None;
        }

        if matches!(
            manager,
            PackageManagerKind::Winget | PackageManagerKind::Scoop
        ) {
            return None;
        }

        for dir in &directories {
            let cand = dir.join(manager.as_str());
            if self.is_trusted_regular_file(&cand) {
                return Some((cand, Vec::new()));
            }
        }
        None
    }

    fn is_trusted_regular_file(&self, candidate: &Path) -> bool {
        self.is_trusted_executable_entry(candidate, false)
    }

    fn is_trusted_executable_entry(&self, candidate: &Path, allow_app_exec_alias: bool) -> bool {
        const IO_REPARSE_TAG_APPEXECLINK: u32 = 0x8000_001B;
        if allow_app_exec_alias && self.platform.platform() == PlatformKind::Windows {
            if let Ok(identity) = self.platform.identity(candidate) {
                if matches!(
                    identity.kind,
                    FileKind::ReparsePoint {
                        tag: IO_REPARSE_TAG_APPEXECLINK
                    }
                ) && Self::is_trusted_owner(
                    identity.owner.as_ref(),
                    &self.platform.current_principal(),
                ) {
                    return true;
                }
            }
        }
        let resolved = self.platform.resolve_symlinks(candidate);
        let Ok(identity) = self.platform.identity(&resolved) else {
            return false;
        };
        identity.kind == FileKind::Regular
            && Self::is_trusted_owner(identity.owner.as_ref(), &self.platform.current_principal())
    }

    fn resolve_windows_scoop_command(&self, directories: &[PathBuf]) -> Option<(PathBuf, Vec<String>)> {
        let system_root = self
            .platform
            .environment_variable("SystemRoot")
            .or_else(|| self.platform.environment_variable("WINDIR"))
            .unwrap_or_else(|| r"C:\Windows".to_string());
        let ps_exe = PathBuf::from(format!(
            r"{system_root}\System32\WindowsPowerShell\v1.0\powershell.exe"
        ));
        if !self.is_trusted_regular_file(&ps_exe) {
            return None;
        }
        for dir in directories {
            let script = dir.join("scoop.ps1");
            if self.is_trusted_regular_file(&script) {
                return Some((
                    ps_exe,
                    vec![
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-ExecutionPolicy".to_string(),
                        "Bypass".to_string(),
                        "-File".to_string(),
                        PlatformPath::file_system_path(&script),
                    ],
                ));
            }
        }
        None
    }

    fn resolve_windows_node_executable(&self, directories: &[PathBuf]) -> Option<PathBuf> {
        for dir in directories {
            let cand = dir.join("node.exe");
            if self.is_trusted_regular_file(&cand) {
                return Some(cand);
            }
        }
        None
    }

    fn windows_script_relative_paths(manager: PackageManagerKind) -> &'static [&'static str] {
        match manager {
            PackageManagerKind::Npm => &["node_modules/npm/bin/npm-cli.js"],
            PackageManagerKind::Pnpm => &[
                "node_modules/pnpm/bin/pnpm.cjs",
                "node_modules/corepack/dist/pnpm.js",
            ],
            PackageManagerKind::Yarn => &[
                "node_modules/yarn/bin/yarn.js",
                "node_modules/corepack/dist/yarn.js",
            ],
            PackageManagerKind::Bun
            | PackageManagerKind::Brew
            | PackageManagerKind::Pipx
            | PackageManagerKind::Uv
            | PackageManagerKind::Winget
            | PackageManagerKind::Scoop => &[],
        }
    }

    fn is_trusted_owner(owner: Option<&Principal>, current: &Principal) -> bool {
        let Some(owner) = owner else {
            return false;
        };
        if owner == current {
            return true;
        }
        match owner {
            Principal::Uid(0) => true,
            Principal::Sid(sid) => sid == "S-1-5-32-544" || sid == "S-1-5-18",
            _ => false,
        }
    }

    /// 廉价存在性提示：在固定 bin 目录里查找包声明的可执行文件名（不启动任何进程）。
    pub fn binary_hint_exists(&self, names: &[String]) -> bool {
        let directories = self.search_directories();
        let suffixes: &[&str] = if self.platform.platform() == PlatformKind::Windows {
            &["", ".exe", ".cmd"]
        } else {
            &[""]
        };
        for name in names {
            for dir in &directories {
                for suffix in suffixes {
                    let cand = dir.join(format!("{name}{suffix}"));
                    if self.platform.identity(&cand).is_ok() {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub(crate) fn environment_for(&self, executable: &Path) -> BTreeMap<String, String> {
        let mut env = BTreeMap::new();
        if self.platform.platform() == PlatformKind::Windows {
            let system_root = self
                .platform
                .environment_variable("SystemRoot")
                .or_else(|| self.platform.environment_variable("WINDIR"))
                .unwrap_or_else(|| r"C:\Windows".to_string());
            let mut path_entries: Vec<String> = Vec::new();
            let mut seen_lower: HashSet<String> = HashSet::new();
            let mut push_unique = |p: String| {
                if seen_lower.insert(p.to_lowercase()) {
                    path_entries.push(p);
                }
            };
            if let Some(parent) = executable.parent() {
                push_unique(PlatformPath::file_system_path(parent));
            }
            for dir in self.search_directories() {
                push_unique(PlatformPath::file_system_path(&dir));
            }
            push_unique(format!(r"{system_root}\System32"));
            push_unique(system_root.clone());

            let home_path = PlatformPath::file_system_path(&self.platform.home_directory());
            env.insert("PATH".to_string(), path_entries.join(";"));
            env.insert("SystemRoot".to_string(), system_root.clone());
            env.insert("WINDIR".to_string(), system_root);
            env.insert("USERPROFILE".to_string(), home_path.clone());
            env.insert("HOME".to_string(), home_path);
            env.insert("CI".to_string(), "1".to_string());
            env.insert("NONINTERACTIVE".to_string(), "1".to_string());
            env.insert("NPM_CONFIG_UPDATE_NOTIFIER".to_string(), "false".to_string());
            env.insert("NPM_CONFIG_FUND".to_string(), "false".to_string());
            env.insert("NPM_CONFIG_AUDIT".to_string(), "false".to_string());
            if let Some(app_data) = self.platform.resolve(PathPlaceholder::AppData) {
                env.insert("APPDATA".to_string(), PlatformPath::file_system_path(&app_data));
            }
            if let Some(local_app_data) = self.platform.resolve(PathPlaceholder::LocalAppData) {
                env.insert(
                    "LOCALAPPDATA".to_string(),
                    PlatformPath::file_system_path(&local_app_data),
                );
            }
            let temp_path = PlatformPath::file_system_path(&self.platform.temporary_roots().user);
            env.insert("TEMP".to_string(), temp_path.clone());
            env.insert("TMP".to_string(), temp_path);
            return env;
        }

        let mut path_entries: Vec<String> = Vec::new();
        let mut push_unique = |p: String| {
            if !path_entries.contains(&p) {
                path_entries.push(p);
            }
        };
        if let Some(parent) = executable.parent() {
            push_unique(PlatformPath::normalize_path(parent));
        }
        for dir in self.search_directories() {
            push_unique(PlatformPath::normalize_path(&dir));
        }
        for sys in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            push_unique(sys.to_string());
        }

        env.insert("PATH".to_string(), path_entries.join(":"));
        env.insert(
            "HOME".to_string(),
            PlatformPath::normalize_path(&self.platform.home_directory()),
        );
        env.insert("LANG".to_string(), "en_US.UTF-8".to_string());
        env.insert("CI".to_string(), "1".to_string());
        env.insert("NONINTERACTIVE".to_string(), "1".to_string());
        env.insert("HOMEBREW_NO_AUTO_UPDATE".to_string(), "1".to_string());
        env.insert("HOMEBREW_NO_ANALYTICS".to_string(), "1".to_string());
        env.insert("HOMEBREW_NO_INSTALL_CLEANUP".to_string(), "1".to_string());
        env.insert("HOMEBREW_NO_ENV_HINTS".to_string(), "1".to_string());
        env.insert("NPM_CONFIG_UPDATE_NOTIFIER".to_string(), "false".to_string());
        env.insert("NPM_CONFIG_FUND".to_string(), "false".to_string());
        env.insert("NPM_CONFIG_AUDIT".to_string(), "false".to_string());
        env
    }

    /// 检测包是否确实由该管理器安装；找不到管理器或命令无法运行时返回 `Unavailable`。
    pub fn detect(
        &self,
        package: &InstallPackageSpec,
    ) -> (PackageInstallState, Option<PackageUninstallStep>) {
        if !is_valid_package_name_for_manager(package.manager, &package.name) {
            return (PackageInstallState::Unavailable, None);
        }
        let Some((executable, leading_args)) = self.resolve_command(package.manager) else {
            return (PackageInstallState::Unavailable, None);
        };
        let mut args = leading_args.clone();
        args.extend(Self::detect_arguments(package));
        let Some(result) = self.launcher.run(
            &executable,
            &args,
            &self.environment_for(&executable),
            Self::DETECTION_TIMEOUT,
            Self::OUTPUT_LIMIT,
        ) else {
            return (PackageInstallState::Unavailable, None);
        };
        if result.timed_out {
            return (PackageInstallState::Unavailable, None);
        }
        if result.exit_code != 0 || !Self::output_mentions(&result.standard_output, package) {
            return (PackageInstallState::NotInstalled, None);
        }
        let mut uninstall_args = leading_args;
        uninstall_args.extend(Self::uninstall_arguments(package));
        let step = PackageUninstallStep {
            manager: package.manager,
            name: package.name.clone(),
            brew_kind: package.brew_kind,
            executable,
            arguments: uninstall_args,
        };
        (PackageInstallState::Installed, Some(step))
    }

    /// 执行卸载步骤。重新校验包名与参数模板，拒绝任何被篡改的步骤。
    pub fn uninstall(&self, step: &PackageUninstallStep) -> PackageStepOutcome {
        let spec = InstallPackageSpec {
            id: String::new(),
            display_name: String::new(),
            manager: step.manager,
            name: step.name.clone(),
            brew_kind: step.brew_kind,
            process_names: Vec::new(),
        };
        if !is_valid_package_name_for_manager(step.manager, &step.name)
            || !self.is_valid_uninstall_step(step, &spec)
        {
            return PackageStepOutcome {
                success: false,
                message: "卸载命令未通过校验，已拒绝执行".to_string(),
                message_detail: Some(LocalizedMessage::new("core.pkg.commandRejected")),
            };
        }
        let Some(result) = self.launcher.run(
            &step.executable,
            &step.arguments,
            &self.environment_for(&step.executable),
            Self::UNINSTALL_TIMEOUT,
            Self::OUTPUT_LIMIT,
        ) else {
            let mgr = step.manager.as_str();
            return PackageStepOutcome {
                success: false,
                message: format!("无法启动 {mgr}"),
                message_detail: Some(LocalizedMessage::with_param(
                    "core.pkg.launchFailed",
                    "manager",
                    LocalizedParam::String(mgr.to_string()),
                )),
            };
        };
        if result.timed_out {
            let mgr = step.manager.as_str();
            let secs = Self::UNINSTALL_TIMEOUT.as_secs() as i64;
            let mut params = BTreeMap::new();
            params.insert("manager".to_string(), LocalizedParam::String(mgr.to_string()));
            params.insert("seconds".to_string(), LocalizedParam::Int(secs));
            return PackageStepOutcome {
                success: false,
                message: format!("{mgr} 执行超时（{secs} 秒），已终止"),
                message_detail: Some(LocalizedMessage::with_params("core.pkg.timedOut", params)),
            };
        }
        if result.exit_code == 0 {
            let mgr = step.manager.as_str();
            let mut params = BTreeMap::new();
            params.insert("manager".to_string(), LocalizedParam::String(mgr.to_string()));
            params.insert("name".to_string(), LocalizedParam::String(step.name.clone()));
            return PackageStepOutcome {
                success: true,
                message: format!("已通过 {mgr} 卸载 {}", step.name),
                message_detail: Some(LocalizedMessage::with_params("core.pkg.uninstalled", params)),
            };
        }
        let mgr = step.manager.as_str();
        let detail = Self::summarize(if result.standard_error.is_empty() {
            &result.standard_output
        } else {
            &result.standard_error
        });
        let mut params = BTreeMap::new();
        params.insert("manager".to_string(), LocalizedParam::String(mgr.to_string()));
        params.insert("code".to_string(), LocalizedParam::Int(i64::from(result.exit_code)));
        params.insert("detail".to_string(), LocalizedParam::String(detail.clone()));
        PackageStepOutcome {
            success: false,
            message: format!("{mgr} 卸载失败（退出码 {}）：{detail}", result.exit_code),
            message_detail: Some(LocalizedMessage::with_params("core.pkg.failed", params)),
        }
    }

    fn is_valid_uninstall_step(&self, step: &PackageUninstallStep, spec: &InstallPackageSpec) -> bool {
        let expected_args = Self::uninstall_arguments(spec);
        let exec_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(
            &step.executable,
        ));
        if self.platform.platform() != PlatformKind::Windows {
            return exec_name == step.manager.as_str() && step.arguments == expected_args;
        }
        let lower_exec = exec_name.to_lowercase();
        if lower_exec == format!("{}.exe", step.manager.as_str())
            || lower_exec == step.manager.as_str()
        {
            return step.arguments == expected_args;
        }
        if lower_exec == "node.exe"
            && step.arguments.len() == expected_args.len() + 1
            && step.arguments[1..] == expected_args
        {
            let script_path = PlatformPath::normalize(&step.arguments[0]).to_lowercase();
            let allowed = Self::windows_script_relative_paths(step.manager);
            if !allowed
                .iter()
                .any(|suffix| script_path.ends_with(&format!("/{}", suffix.to_lowercase())))
            {
                return false;
            }
            return self.is_trusted_regular_file(Path::new(&step.arguments[0]));
        }
        if step.manager == PackageManagerKind::Scoop
            && lower_exec == "powershell.exe"
            && step.arguments.len() == expected_args.len() + 6
            && step.arguments[0] == "-NoProfile"
            && step.arguments[1] == "-NonInteractive"
            && step.arguments[2] == "-ExecutionPolicy"
            && step.arguments[3] == "Bypass"
            && step.arguments[4] == "-File"
            && step.arguments[6..] == expected_args
        {
            let script_path = PlatformPath::normalize(&step.arguments[5]).to_lowercase();
            if !script_path.ends_with("/scoop/shims/scoop.ps1")
                && !script_path.ends_with("/scoop.ps1")
            {
                return false;
            }
            return self.is_trusted_regular_file(Path::new(&step.arguments[5]));
        }
        false
    }

    pub fn summarize(text: &str) -> String {
        let lines: Vec<&str> = text
            .lines()
            .map(|l| l.trim_matches([' ', '\t', '\r']))
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            return "无输出".to_string();
        }
        let start = lines.len().saturating_sub(3);
        let joined = lines[start..].join(" | ");
        joined.chars().take(400).collect()
    }
}
