use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::inventory::command_probe::{CommandProbe, CommandProbeOutcome};
use crate::inventory::models::{McpHealthStatus, McpServerEntry, McpTransport};
use crate::models::{LocalizedMessage, LocalizedParam};
use crate::platform::{FileKind, PlatformAdapter, PlatformPath};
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
            if Self::needs_probe(entry) {
                if let Some(ref cmd) = entry.command {
                    commands_to_probe.insert(cmd.clone());
                }
            }
        }
        let probe_results = CommandProbe::probe_all(&commands_to_probe, platform, launcher, budget);
        let home = platform.home_directory();
        let needs_npx_cache = entries.iter().any(|e| {
            e.status_reason.as_deref() != Some("disabled")
                && e.transport == McpTransport::Stdio
                && Self::launcher_kind(e.command.as_deref()) == McpLauncherKind::Npx
        });
        let cached_npx_hash_dirs: Option<Vec<PathBuf>> = if needs_npx_cache {
            Some(
                platform
                    .contents_of_directory(&home.join(".npm/_npx"))
                    .unwrap_or_default(),
            )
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

    fn needs_probe(entry: &McpServerEntry) -> bool {
        if entry.status_reason.as_deref() == Some("disabled")
            || entry.transport != McpTransport::Stdio
        {
            return false;
        }
        let Some(ref command) = entry.command else {
            return false;
        };
        if command.starts_with('/')
            || command.starts_with('~')
            || command.starts_with("./")
            || command.starts_with("../")
        {
            return false;
        }
        if command.contains('$') || Self::is_windows_absolute(command) {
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

        let Some(ref command) = e.command else {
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

        if effective_command.starts_with("./")
            || effective_command.starts_with("../")
            || effective_command.contains('$')
        {
            return Self::replacing(
                e,
                McpHealthStatus::Unknown,
                Some("relativeCommand"),
                false,
            );
        }

        let mut outside_path = false;
        match probe_results.get(command) {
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
                if let Some(package) = Self::package_name_from_args(&e.args) {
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
        let rest = command.strip_prefix("~/")?;
        Some(PlatformPath::file_system_path(&home.join(rest)))
    }

    pub fn is_windows_absolute(s: &str) -> bool {
        let bytes = s.as_bytes();
        bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
    }

    pub fn launcher_kind(command: Option<&str>) -> McpLauncherKind {
        let Some(command) = command else {
            return McpLauncherKind::Other;
        };
        let name = PlatformPath::last_path_component(command).to_lowercase();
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
            let npx_root = home.join(".npm/_npx");
            let Ok(listed) = platform.contents_of_directory(&npx_root) else {
                return false;
            };
            owned_hashes = listed;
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
        let dir = match kind {
            McpLauncherKind::Uvx => home.join(".cache/uv/archive-v0"),
            McpLauncherKind::Bunx => home.join(".bun/install/cache"),
            McpLauncherKind::Npx | McpLauncherKind::Runtime | McpLauncherKind::Other => {
                return false;
            }
        };
        platform
            .contents_of_directory(&dir)
            .is_ok_and(|entries| !entries.is_empty())
    }
}
