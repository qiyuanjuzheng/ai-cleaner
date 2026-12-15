use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::inventory::command_probe::{CommandProbe, CommandProbeOutcome};
use crate::inventory::models::{McpHealthStatus, McpServerEntry, McpTransport};
use crate::models::{LocalizedMessage, LocalizedParam};
use crate::platform::{FileKind, PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath};
use crate::process::ProcessLaunching;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpLauncherKind {
    Npx,
    Uvx,
    Bunx,
    Runtime,
    Other,
}

/// 按规范给 MCP server 条目填只读健康判定（1:1 port of Swift `MCPHealthEvaluator`）。
/// 绝不 spawn MCP server 进程；唯一的子进程由 `CommandProbe` 负责。
pub struct McpHealthEvaluator;

impl McpHealthEvaluator {
    pub const TOTAL_BUDGET: Duration = Duration::from_secs(10);

    pub fn evaluate(
        entries: &[McpServerEntry],
        platform: &Arc<dyn PlatformAdapter>,
        launcher: &Arc<dyn ProcessLaunching>,
        budget: Duration,
    ) -> Vec<McpServerEntry> {
        let mut commands_to_probe: HashSet<String> = HashSet::new();
        for entry in entries {
            let (effective_cmd, _) = Self::effective_command_and_args(entry);
            if Self::needs_probe_command(entry, effective_cmd.as_deref()) {
                if let Some(cmd) = effective_cmd {
                    commands_to_probe.insert(cmd);
                }
            }
        }
        let probe_results = CommandProbe::probe_all(&commands_to_probe, platform, launcher, budget);
        let home = platform.home_directory();
        let needs_npx_cache = entries.iter().any(|e| {
            let (effective_cmd, _) = Self::effective_command_and_args(e);
            e.status_reason.as_deref() != Some("disabled")
                && e.transport == McpTransport::Stdio
                && Self::launcher_kind(effective_cmd.as_deref()) == McpLauncherKind::Npx
        });
        let cached_npx_hash_dirs: Option<Vec<PathBuf>> = if needs_npx_cache {
            Some(Self::list_npx_hash_dirs(&home, platform.as_ref()))
        } else {
            None
        };

        entries
            .iter()
            .map(|e| {
                Self::reify(
                    e,
                    &probe_results,
                    &home,
                    platform.as_ref(),
                    cached_npx_hash_dirs.as_deref(),
                )
            })
            .collect()
    }

    /// On Windows, MCP configs frequently wrap `npx`/`uvx` as `cmd /c npx -y <pkg>`.
    /// Unwrap that wrapper so health evaluation probes the real launcher and its cache.
    fn effective_command_and_args(entry: &McpServerEntry) -> (Option<String>, Vec<String>) {
        let Some(ref raw_cmd) = entry.command else {
            return (None, entry.args.clone());
        };
        let base = Self::strip_windows_exec_ext(&PlatformPath::last_path_component(raw_cmd));
        if base == "cmd" {
            if let Some(flag) = entry.args.first() {
                if flag.eq_ignore_ascii_case("/c") || flag.eq_ignore_ascii_case("/k") {
                    if let Some(inner_cmd) = entry.args.get(1) {
                        if !inner_cmd.trim().is_empty() {
                            return (Some(inner_cmd.clone()), entry.args[2..].to_vec());
                        }
                    }
                }
            }
        }
        (Some(raw_cmd.clone()), entry.args.clone())
    }

    fn is_relative_or_env_command(command: &str) -> bool {
        command.starts_with("./")
            || command.starts_with("../")
            || command.starts_with(".\\")
            || command.starts_with("..\\")
            || command.contains('$')
            || command.contains('%')
    }

    fn needs_probe_command(entry: &McpServerEntry, command: Option<&str>) -> bool {
        if entry.status_reason.as_deref() == Some("disabled")
            || entry.transport != McpTransport::Stdio
        {
            return false;
        }
        let Some(command) = command else {
            return false;
        };
        if command.starts_with('/')
            || command.starts_with('~')
            || Self::is_relative_or_env_command(command)
            || Self::is_windows_absolute(command)
        {
            return false;
        }
        true
    }

    fn reify(
        e: &McpServerEntry,
        probe_results: &HashMap<String, CommandProbeOutcome>,
        home: &Path,
        platform: &dyn PlatformAdapter,
        cached_npx_hash_dirs: Option<&[PathBuf]>,
    ) -> McpServerEntry {
        if e.status_reason.as_deref() == Some("disabled") {
            return e.clone();
        }

        match e.transport {
            McpTransport::Http | McpTransport::Sse => {
                return Self::replacing(e, McpHealthStatus::Unknown, Some("remoteTransport"), false);
            }
            McpTransport::Unknown => return e.clone(),
            McpTransport::Stdio => {}
        }

        let (resolved_cmd_opt, effective_args) = Self::effective_command_and_args(e);
        let Some(ref command) = resolved_cmd_opt else {
            return Self::replacing(e, McpHealthStatus::Unknown, Some("probeUnavailable"), false);
        };

        let mut effective_command = command.clone();
        if command.starts_with('~') {
            let Some(expanded) = Self::resolve_tilde(command, home) else {
                return Self::replacing(
                    e,
                    McpHealthStatus::Unknown,
                    Some("relativeCommand"),
                    false,
                );
            };
            effective_command = expanded;
        }

        if effective_command.starts_with('/') || Self::is_windows_absolute(&effective_command) {
            if CommandProbe::is_regular_executable_file(Path::new(&effective_command), platform) {
                return Self::replacing(e, McpHealthStatus::Ok, None, false);
            }
            return Self::replacing(
                e,
                McpHealthStatus::Broken,
                Some("commandPathMissing"),
                false,
            );
        }

        if Self::is_relative_or_env_command(&effective_command) {
            return Self::replacing(
                e,
                McpHealthStatus::Unknown,
                Some("relativeCommand"),
                false,
            );
        }

        let mut outside_path = false;
        match probe_results.get(command.as_str()) {
            Some(CommandProbeOutcome::Found) => {}
            Some(CommandProbeOutcome::FoundOutsidePath) => {
                outside_path = true;
            }
            Some(CommandProbeOutcome::NotFound) => {
                return Self::replacing(
                    e,
                    McpHealthStatus::Broken,
                    Some("commandNotFound"),
                    false,
                );
            }
            Some(CommandProbeOutcome::Unavailable) => {
                return Self::replacing(
                    e,
                    McpHealthStatus::Unknown,
                    Some("probeUnavailable"),
                    false,
                );
            }
            None => {
                return Self::replacing(e, McpHealthStatus::Unknown, Some("probeTimeout"), false);
            }
        }

        let kind = Self::launcher_kind(Some(&effective_command));
        let (status, reason): (McpHealthStatus, Option<&str>) = match kind {
            McpLauncherKind::Runtime | McpLauncherKind::Other => (
                McpHealthStatus::Ok,
                outside_path.then_some("commandFoundOutsidePath"),
            ),
            McpLauncherKind::Npx => {
                if let Some(package) = Self::package_name_from_args(&effective_args) {
                    if Self::npx_cache_contains(&package, home, platform, cached_npx_hash_dirs) {
                        (McpHealthStatus::Ok, Some("packageCached"))
                    } else {
                        (McpHealthStatus::Warn, Some("packageNotCached"))
                    }
                } else {
                    (
                        McpHealthStatus::Ok,
                        outside_path.then_some("commandFoundOutsidePath"),
                    )
                }
            }
            McpLauncherKind::Uvx | McpLauncherKind::Bunx => {
                if Self::weak_cache_non_empty(kind, home, platform) {
                    (McpHealthStatus::Ok, Some("launcherCacheReady"))
                } else {
                    (McpHealthStatus::Warn, Some("launcherCacheOnly"))
                }
            }
        };
        Self::replacing(e, status, reason, outside_path)
    }

    fn replacing(
        e: &McpServerEntry,
        status: McpHealthStatus,
        reason: Option<&str>,
        outside_path: bool,
    ) -> McpServerEntry {
        let status_reason_message = reason.map(|key| {
            let msg_key = format!("inventory.reason.{key}");
            if key == "launcherCacheOnly" || key == "launcherCacheReady" {
                let mut params = BTreeMap::new();
                params.insert(
                    "launcher".to_string(),
                    LocalizedParam::String(e.command.clone().unwrap_or_default()),
                );
                LocalizedMessage::with_params(msg_key, params)
            } else {
                LocalizedMessage::new(msg_key)
            }
        });
        let mut next = e.clone();
        next.status = status;
        next.status_reason = reason.map(str::to_string);
        next.status_reason_message = status_reason_message;
        next.command_outside_path = outside_path;
        next
    }

    pub fn resolve_tilde(command: &str, home: &Path) -> Option<String> {
        if command == "~" {
            return Some(PlatformPath::file_system_path(home));
        }
        let rest = command
            .strip_prefix("~/")
            .or_else(|| command.strip_prefix("~\\"))?;
        Some(PlatformPath::file_system_path(&home.join(rest)))
    }

    pub fn is_windows_absolute(s: &str) -> bool {
        let bytes = s.as_bytes();
        bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
    }

    fn strip_windows_exec_ext(name: &str) -> String {
        let lower = name.to_ascii_lowercase();
        for ext in [".exe", ".cmd", ".bat", ".com"] {
            if let Some(stem) = lower.strip_suffix(ext) {
                return stem.to_string();
            }
        }
        lower
    }

    pub fn launcher_kind(command: Option<&str>) -> McpLauncherKind {
        let Some(command) = command else {
            return McpLauncherKind::Other;
        };
        let name = Self::strip_windows_exec_ext(&PlatformPath::last_path_component(command));
        match name.as_str() {
            "npx" => McpLauncherKind::Npx,
            "uvx" => McpLauncherKind::Uvx,
            "bunx" => McpLauncherKind::Bunx,
            "node" | "python" | "python3" | "uv" | "deno" | "bun" => McpLauncherKind::Runtime,
            _ => McpLauncherKind::Other,
        }
    }

    pub fn package_name_from_args(args: &[String]) -> Option<String> {
        const FLAGS_WITH_VALUE: &[&str] = &["-p", "--package", "--packages", "-c", "--call", "--from"];
        let mut skip_next = false;
        for arg in args {
            if skip_next {
                skip_next = false;
                continue;
            }
            if arg == "--" {
                continue;
            }
            if arg.starts_with('-') {
                if FLAGS_WITH_VALUE.contains(&arg.as_str()) {
                    skip_next = true;
                }
                continue;
            }
            return Some(Self::strip_version(arg));
        }
        None
    }

    fn strip_version(spec: &str) -> String {
        if let Some(slash) = spec.rfind('/') {
            let after_slash = &spec[slash + 1..];
            if let Some(rel_at) = after_slash.find('@') {
                return spec[..slash + 1 + rel_at].to_string();
            }
            return spec.to_string();
        }
        if let Some(at) = spec.find('@') {
            if at != 0 {
                return spec[..at].to_string();
            }
        }
        spec.to_string()
    }

    fn npx_cache_roots(home: &Path, platform: &dyn PlatformAdapter) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        if let Some(custom) = platform
            .environment_variable("npm_config_cache")
            .or_else(|| platform.environment_variable("NPM_CONFIG_CACHE"))
            .filter(|v| !v.trim().is_empty() && PlatformPath::is_absolute(v.trim()))
        {
            roots.push(PathBuf::from(custom.trim()).join("_npx"));
        }
        if platform.platform() == PlatformKind::Windows {
            let local_app_data = platform
                .resolve(PathPlaceholder::LocalAppData)
                .unwrap_or_else(|| home.join("AppData/Local"));
            roots.push(local_app_data.join("npm-cache/_npx"));
        }
        roots.push(home.join(".npm/_npx"));
        roots
    }

    fn list_npx_hash_dirs(home: &Path, platform: &dyn PlatformAdapter) -> Vec<PathBuf> {
        let mut dirs = Vec::new();
        for root in Self::npx_cache_roots(home, platform) {
            if let Ok(entries) = platform.contents_of_directory(&root) {
                dirs.extend(entries);
            }
        }
        dirs
    }

    pub fn npx_cache_contains(
        package_name: &str,
        home: &Path,
        platform: &dyn PlatformAdapter,
        preloaded_hashes: Option<&[PathBuf]>,
    ) -> bool {
        if !Self::is_safe_npm_package_name(package_name) {
            return false;
        }
        let owned_hashes;
        let hashes: &[PathBuf] = if let Some(preloaded) = preloaded_hashes {
            preloaded
        } else {
            owned_hashes = Self::list_npx_hash_dirs(home, platform);
            &owned_hashes
        };
        for hash in hashes {
            let candidate = hash.join("node_modules").join(package_name);
            if matches!(platform.identity(&candidate), Ok(id) if id.kind == FileKind::Directory) {
                return true;
            }
        }
        false
    }

    pub fn is_safe_npm_package_name(name: &str) -> bool {
        if name.is_empty()
            || name.starts_with('/')
            || name.ends_with('/')
            || name.contains('\\')
            || name.contains('\0')
        {
            return false;
        }
        let segments: Vec<&str> = name.split('/').collect();
        if segments.len() != 1 && segments.len() != 2 {
            return false;
        }
        for seg in &segments {
            if seg.is_empty() || *seg == "." || *seg == ".." {
                return false;
            }
        }
        if segments.len() == 2 {
            return segments[0].starts_with('@') && segments[0].len() > 1;
        }
        true
    }

    pub fn weak_cache_non_empty(
        kind: McpLauncherKind,
        home: &Path,
        platform: &dyn PlatformAdapter,
    ) -> bool {
        let candidate_dirs: Vec<PathBuf> = match kind {
            McpLauncherKind::Uvx => {
                let mut dirs = Vec::new();
                if let Some(custom) = platform
                    .environment_variable("UV_CACHE_DIR")
                    .filter(|v| !v.trim().is_empty() && PlatformPath::is_absolute(v.trim()))
                {
                    dirs.push(PathBuf::from(custom.trim()).join("archive-v0"));
                }
                match platform.platform() {
                    PlatformKind::Windows => {
                        let local_app_data = platform
                            .resolve(PathPlaceholder::LocalAppData)
                            .unwrap_or_else(|| home.join("AppData/Local"));
                        dirs.push(local_app_data.join("uv/cache/archive-v0"));
                    }
                    PlatformKind::Macos => {
                        let caches = platform
                            .resolve(PathPlaceholder::Caches)
                            .unwrap_or_else(|| home.join("Library/Caches"));
                        dirs.push(caches.join("uv/archive-v0"));
                    }
                    PlatformKind::Linux => {
                        let xdg_cache = platform
                            .resolve(PathPlaceholder::XdgCache)
                            .unwrap_or_else(|| home.join(".cache"));
                        dirs.push(xdg_cache.join("uv/archive-v0"));
                    }
                }
                dirs.push(home.join(".cache/uv/archive-v0"));
                dirs
            }
            McpLauncherKind::Bunx => {
                let mut dirs = Vec::new();
                if let Some(custom) = platform
                    .environment_variable("BUN_INSTALL_CACHE_DIR")
                    .filter(|v| !v.trim().is_empty() && PlatformPath::is_absolute(v.trim()))
                {
                    dirs.push(PathBuf::from(custom.trim()));
                } else if let Some(bun_install) = platform
                    .environment_variable("BUN_INSTALL")
                    .filter(|v| !v.trim().is_empty() && PlatformPath::is_absolute(v.trim()))
                {
                    dirs.push(PathBuf::from(bun_install.trim()).join("install/cache"));
                }
                dirs.push(home.join(".bun/install/cache"));
                dirs
            }
            McpLauncherKind::Npx | McpLauncherKind::Runtime | McpLauncherKind::Other => {
                return false;
            }
        };
        candidate_dirs.iter().any(|dir| {
            platform
                .contents_of_directory(dir)
                .is_ok_and(|entries| !entries.is_empty())
        })
    }
}
