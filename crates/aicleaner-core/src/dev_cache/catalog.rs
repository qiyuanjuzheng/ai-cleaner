use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::dev_cache::models::{
    DevCacheActionKind, DevCacheEcosystem, DevCacheScope, DevCacheToolID,
};
use crate::platform::{FileKind, PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath};
use crate::process::ProcessLaunching;
use crate::uninstall::{PackageManagerKind, PackageManagerRunner};
use crate::utilities::sha256_hex;

/// Resolved candidate specification produced by `DevCacheCatalog` prior to scanning and safety evaluation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevCacheCandidateSpec {
    pub id: String,
    pub tool_id: DevCacheToolID,
    pub tool_name: String,
    pub sub_label_key: Option<String>,
    pub project_name: Option<String>,
    pub project_root_path: Option<PathBuf>,
    pub ecosystem: DevCacheEcosystem,
    pub scope: DevCacheScope,
    pub cache_path: PathBuf,
    pub action_kind: DevCacheActionKind,
    pub executable_name: Option<String>,
    pub prune_arguments: Vec<String>,
    pub process_names: Vec<String>,
    pub preserved_env_keys: Vec<String>,
    /// Raw environment override or probed path string before normalization, preserved so
    /// `DevCacheScanner` can reject relative paths or `..` traversal segments.
    pub raw_env_path: Option<String>,
}

impl DevCacheCandidateSpec {
    pub fn command_preview(&self) -> Option<String> {
        if self.action_kind != DevCacheActionKind::CliPrune {
            return None;
        }
        let exec = self.executable_name.as_deref()?;
        if self.prune_arguments.is_empty() {
            return None;
        }
        let mut parts = Vec::with_capacity(self.prune_arguments.len() + 1);
        parts.push(exec.to_string());
        parts.extend(self.prune_arguments.iter().cloned());
        Some(parts.join(" "))
    }
}

/// Static catalog for the 8 built-in global developer tool caches and bounded Cargo `target/` discovery
/// (1:1 port of Swift `DevCacheCatalog`).
pub struct DevCacheCatalog;

impl DevCacheCatalog {
    pub const CARGO_TARGET_MAX_DEPTH: usize = 4;
    const PNPM_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
    const PNPM_PROBE_OUTPUT_LIMIT: usize = 4096;

    const SKIPPED_DIRECTORY_NAMES: &'static [&'static str] = &[
        "node_modules",
        "target",
        "dist",
        "build",
        "Pods",
        "DerivedData",
        "venv",
        "__pycache__",
    ];

    pub fn resolve_global_candidates(
        platform: &Arc<dyn PlatformAdapter>,
        launcher: &Arc<dyn ProcessLaunching>,
        executable_search_directories: Option<&[PathBuf]>,
    ) -> Vec<DevCacheCandidateSpec> {
        let mut specs = Vec::new();
        let p = platform.as_ref();

        // 1. uv (cliPrune)
        let (uv_url, uv_raw) = Self::resolve_uv_cache_path(p);
        specs.push(DevCacheCandidateSpec {
            id: "devcache:uv:cache".to_string(),
            tool_id: DevCacheToolID::Uv,
            tool_name: "uv".to_string(),
            sub_label_key: None,
            project_name: None,
            project_root_path: None,
            ecosystem: DevCacheEcosystem::Python,
            scope: DevCacheScope::GlobalCache,
            cache_path: uv_url,
            action_kind: DevCacheActionKind::CliPrune,
            executable_name: Some("uv".to_string()),
            prune_arguments: vec!["cache".to_string(), "prune".to_string()],
            process_names: vec!["uv".to_string()],
            preserved_env_keys: vec![
                "UV_CACHE_DIR".to_string(),
                "XDG_CACHE_HOME".to_string(),
                "LOCALAPPDATA".to_string(),
            ],
            raw_env_path: uv_raw,
        });

        // 2. pnpm (cliPrune)
        let (pnpm_url, pnpm_raw) =
            Self::resolve_pnpm_store_path(platform, launcher, executable_search_directories);
        specs.push(DevCacheCandidateSpec {
            id: "devcache:pnpm:store".to_string(),
            tool_id: DevCacheToolID::Pnpm,
            tool_name: "pnpm".to_string(),
            sub_label_key: None,
            project_name: None,
            project_root_path: None,
            ecosystem: DevCacheEcosystem::Javascript,
            scope: DevCacheScope::GlobalCache,
            cache_path: pnpm_url,
            action_kind: DevCacheActionKind::CliPrune,
            executable_name: Some("pnpm".to_string()),
            prune_arguments: vec!["store".to_string(), "prune".to_string()],
            process_names: vec!["pnpm".to_string()],
            preserved_env_keys: vec![
                "PNPM_STORE_DIR".to_string(),
                "PNPM_HOME".to_string(),
                "XDG_DATA_HOME".to_string(),
                "LOCALAPPDATA".to_string(),
            ],
            raw_env_path: pnpm_raw,
        });

        // 3. Homebrew (cliPrune, POSIX only)
        if p.platform() != PlatformKind::Windows {
            let (brew_url, brew_raw) = Self::resolve_homebrew_cache_path(p);
            specs.push(DevCacheCandidateSpec {
                id: "devcache:homebrew:cache".to_string(),
                tool_id: DevCacheToolID::Homebrew,
                tool_name: "Homebrew".to_string(),
                sub_label_key: None,
                project_name: None,
                project_root_path: None,
                ecosystem: DevCacheEcosystem::System,
                scope: DevCacheScope::GlobalCache,
                cache_path: brew_url,
                action_kind: DevCacheActionKind::CliPrune,
                executable_name: Some("brew".to_string()),
                prune_arguments: vec!["cleanup".to_string(), "--prune=7".to_string()],
                process_names: vec!["brew".to_string()],
                preserved_env_keys: vec![
                    "HOMEBREW_CACHE".to_string(),
                    "XDG_CACHE_HOME".to_string(),
                ],
                raw_env_path: brew_raw,
            });
        }

        // 4. pip (trashDirectory)
        let (pip_url, pip_raw) = Self::resolve_pip_cache_path(p);
        specs.push(DevCacheCandidateSpec {
            id: "devcache:pip:cache".to_string(),
            tool_id: DevCacheToolID::Pip,
            tool_name: "pip".to_string(),
            sub_label_key: None,
            project_name: None,
            project_root_path: None,
            ecosystem: DevCacheEcosystem::Python,
            scope: DevCacheScope::GlobalCache,
            cache_path: pip_url,
            action_kind: DevCacheActionKind::TrashDirectory,
            executable_name: None,
            prune_arguments: Vec::new(),
            process_names: vec!["pip".to_string(), "pip3".to_string()],
            preserved_env_keys: Vec::new(),
            raw_env_path: pip_raw,
        });

        // 5. npm (trashDirectory: _cacache, _npx, _logs)
        specs.extend(Self::resolve_npm_candidates(p));

        // 6. Yarn (trashDirectory)
        let (yarn_url, yarn_raw) = Self::resolve_yarn_cache_path(p);
        specs.push(DevCacheCandidateSpec {
            id: "devcache:yarn:cache".to_string(),
            tool_id: DevCacheToolID::Yarn,
            tool_name: "Yarn".to_string(),
            sub_label_key: None,
            project_name: None,
            project_root_path: None,
            ecosystem: DevCacheEcosystem::Javascript,
            scope: DevCacheScope::GlobalCache,
            cache_path: yarn_url,
            action_kind: DevCacheActionKind::TrashDirectory,
            executable_name: None,
            prune_arguments: Vec::new(),
            process_names: vec!["yarn".to_string()],
            preserved_env_keys: Vec::new(),
            raw_env_path: yarn_raw,
        });

        // 7. Bun (trashDirectory — never ~/.bun/bin)
        let (bun_url, bun_raw) = Self::resolve_bun_cache_path(p);
        specs.push(DevCacheCandidateSpec {
            id: "devcache:bun:cache".to_string(),
            tool_id: DevCacheToolID::Bun,
            tool_name: "Bun".to_string(),
            sub_label_key: None,
            project_name: None,
            project_root_path: None,
            ecosystem: DevCacheEcosystem::Javascript,
            scope: DevCacheScope::GlobalCache,
            cache_path: bun_url,
            action_kind: DevCacheActionKind::TrashDirectory,
            executable_name: None,
            prune_arguments: Vec::new(),
            process_names: vec!["bun".to_string()],
            preserved_env_keys: Vec::new(),
            raw_env_path: bun_raw,
        });

        // 8. Cargo global caches (trashDirectory)
        specs.extend(Self::resolve_cargo_global_candidates(p));

        specs
    }

    /// Bounded BFS discovery of Cargo `target/` build directories under configured repository roots.
    pub fn discover_cargo_targets(
        repo_roots: &[PathBuf],
        platform: &dyn PlatformAdapter,
    ) -> Vec<DevCacheCandidateSpec> {
        let mut discovered = Vec::new();
        let mut seen_target_keys: HashSet<String> = HashSet::new();
        let mut visited_dir_keys: HashSet<String> = HashSet::new();
        let ci = platform.paths_are_case_insensitive();

        for root in repo_roots {
            if !matches!(platform.identity(root), Ok(id) if id.kind == FileKind::Directory) {
                continue;
            }
            let norm_root = PlatformPath::to_path_buf(&PlatformPath::normalize_path(root));
            let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
            queue.push_back((norm_root, 0));

            while let Some((current, depth)) = queue.pop_front() {
                let dir_key =
                    PlatformPath::comparison_key(&PlatformPath::normalize_path(&current), ci);
                if !visited_dir_keys.insert(dir_key) {
                    continue;
                }

                if let Some(spec) = Self::make_cargo_target_spec_if_valid(&current, platform) {
                    let target_key = PlatformPath::comparison_key(
                        &PlatformPath::normalize_path(&spec.cache_path),
                        ci,
                    );
                    if seen_target_keys.insert(target_key) {
                        discovered.push(spec);
                    }
                }

                if depth >= Self::CARGO_TARGET_MAX_DEPTH {
                    continue;
                }
                let Ok(children) = platform.contents_of_directory(&current) else {
                    continue;
                };
                for child in children {
                    let name =
                        PlatformPath::last_path_component(&PlatformPath::normalize_path(&child));
                    if name.is_empty()
                        || name.starts_with('.')
                        || Self::SKIPPED_DIRECTORY_NAMES.contains(&name.as_str())
                    {
                        continue;
                    }
                    if !matches!(platform.identity(&child), Ok(id) if id.kind == FileKind::Directory)
                    {
                        continue;
                    }
                    queue.push_back((
                        PlatformPath::to_path_buf(&PlatformPath::normalize_path(&child)),
                        depth + 1,
                    ));
                }
            }
        }

        discovered.sort_by(|lhs, rhs| {
            PlatformPath::normalize_path(&lhs.cache_path)
                .cmp(&PlatformPath::normalize_path(&rhs.cache_path))
        });
        discovered
    }

    fn make_cargo_target_spec_if_valid(
        project_dir: &Path,
        platform: &dyn PlatformAdapter,
    ) -> Option<DevCacheCandidateSpec> {
        let cargo_toml = project_dir.join("Cargo.toml");
        if !matches!(platform.identity(&cargo_toml), Ok(id) if id.kind == FileKind::Regular) {
            return None;
        }
        let target_dir = project_dir.join("target");
        if !matches!(platform.identity(&target_dir), Ok(id) if id.kind == FileKind::Directory) {
            return None;
        }
        if !Self::has_cargo_target_marker(&target_dir, platform) {
            return None;
        }

        let normalized_target = PlatformPath::normalize_path(&target_dir);
        let digest = sha256_hex(normalized_target.as_bytes());
        let digest_prefix = &digest[..16];
        let project_name =
            PlatformPath::last_path_component(&PlatformPath::normalize_path(project_dir));

        Some(DevCacheCandidateSpec {
            id: format!("devcache:cargo-target:{digest_prefix}"),
            tool_id: DevCacheToolID::CargoTarget,
            tool_name: "Cargo target".to_string(),
            sub_label_key: None,
            project_name: Some(project_name),
            project_root_path: Some(PlatformPath::to_path_buf(&PlatformPath::normalize_path(
                project_dir,
            ))),
            ecosystem: DevCacheEcosystem::Rust,
            scope: DevCacheScope::ProjectBuild,
            cache_path: PlatformPath::to_path_buf(&normalized_target),
            action_kind: DevCacheActionKind::TrashDirectory,
            executable_name: None,
            prune_arguments: Vec::new(),
            process_names: vec![
                "cargo".to_string(),
                "rustc".to_string(),
                "rust-analyzer".to_string(),
            ],
            preserved_env_keys: Vec::new(),
            raw_env_path: None,
        })
    }

    fn has_cargo_target_marker(target_dir: &Path, platform: &dyn PlatformAdapter) -> bool {
        for marker in ["CACHEDIR.TAG", ".rustc_info.json"] {
            if matches!(
                platform.identity(&target_dir.join(marker)),
                Ok(id) if id.kind == FileKind::Regular
            ) {
                return true;
            }
        }
        for marker in ["debug", "release"] {
            if matches!(
                platform.identity(&target_dir.join(marker)),
                Ok(id) if id.kind == FileKind::Directory
            ) {
                return true;
            }
        }
        false
    }

    // MARK: - Global Tool Path Resolvers

    fn non_empty_env(key: &str, platform: &dyn PlatformAdapter) -> Option<String> {
        let val = platform.environment_variable(key)?;
        let trimmed = val.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    fn local_app_data_path(platform: &dyn PlatformAdapter) -> PathBuf {
        if let Some(raw) = Self::non_empty_env("LOCALAPPDATA", platform) {
            return PathBuf::from(raw);
        }
        if let Some(resolved) = platform.resolve(PathPlaceholder::LocalAppData) {
            return resolved;
        }
        platform.home_directory().join("AppData/Local")
    }

    fn xdg_cache_path(platform: &dyn PlatformAdapter) -> PathBuf {
        if let Some(raw) = Self::non_empty_env("XDG_CACHE_HOME", platform) {
            if PlatformPath::is_absolute(&raw) {
                return PathBuf::from(raw);
            }
        }
        if let Some(resolved) = platform.resolve(PathPlaceholder::XdgCache) {
            return resolved;
        }
        platform.home_directory().join(".cache")
    }

    fn xdg_data_path(platform: &dyn PlatformAdapter) -> PathBuf {
        if let Some(raw) = Self::non_empty_env("XDG_DATA_HOME", platform) {
            if PlatformPath::is_absolute(&raw) {
                return PathBuf::from(raw);
            }
        }
        if let Some(resolved) = platform.resolve(PathPlaceholder::XdgData) {
            return resolved;
        }
        platform.home_directory().join(".local/share")
    }

    fn macos_caches_path(platform: &dyn PlatformAdapter) -> PathBuf {
        platform
            .resolve(PathPlaceholder::Caches)
            .unwrap_or_else(|| platform.home_directory().join("Library/Caches"))
    }

    fn shared_cache_root_override(platform: &dyn PlatformAdapter) -> Option<String> {
        match platform.platform() {
            PlatformKind::Macos => None,
            PlatformKind::Linux => {
                let raw = Self::non_empty_env("XDG_CACHE_HOME", platform)?;
                if !PlatformPath::is_absolute(&raw) {
                    return None;
                }
                let default_norm =
                    PlatformPath::normalize_path(&platform.home_directory().join(".cache"));
                if PlatformPath::normalize(&raw) == default_norm {
                    None
                } else {
                    Some(raw)
                }
            }
            PlatformKind::Windows => {
                let raw = Self::non_empty_env("LOCALAPPDATA", platform)?;
                let default_norm = PlatformPath::normalize_path(
                    &platform.home_directory().join("AppData/Local"),
                );
                if PlatformPath::normalize(&raw).eq_ignore_ascii_case(&default_norm) {
                    None
                } else {
                    Some(raw)
                }
            }
        }
    }

    fn resolve_uv_cache_path(platform: &dyn PlatformAdapter) -> (PathBuf, Option<String>) {
        if let Some(override_val) = Self::non_empty_env("UV_CACHE_DIR", platform) {
            return (PathBuf::from(&override_val), Some(override_val));
        }
        let path = match platform.platform() {
            PlatformKind::Macos => Self::macos_caches_path(platform).join("uv"),
            PlatformKind::Linux => Self::xdg_cache_path(platform).join("uv"),
            PlatformKind::Windows => Self::local_app_data_path(platform).join("uv/cache"),
        };
        (path, None)
    }

    fn resolve_pnpm_store_path(
        platform: &Arc<dyn PlatformAdapter>,
        launcher: &Arc<dyn ProcessLaunching>,
        executable_search_directories: Option<&[PathBuf]>,
    ) -> (PathBuf, Option<String>) {
        let p = platform.as_ref();
        if let Some(override_val) = Self::non_empty_env("PNPM_STORE_DIR", p) {
            return (PathBuf::from(&override_val), Some(override_val));
        }
        if let Some(probed) =
            Self::probe_pnpm_store_path(platform, launcher, executable_search_directories)
        {
            return (probed.0, Some(probed.1));
        }
        let path = match p.platform() {
            PlatformKind::Macos => p.home_directory().join("Library/pnpm/store"),
            PlatformKind::Linux => Self::xdg_data_path(p).join("pnpm/store"),
            PlatformKind::Windows => Self::local_app_data_path(p).join("pnpm/store"),
        };
        (path, None)
    }

    fn probe_pnpm_store_path(
        platform: &Arc<dyn PlatformAdapter>,
        launcher: &Arc<dyn ProcessLaunching>,
        executable_search_directories: Option<&[PathBuf]>,
    ) -> Option<(PathBuf, String)> {
        let runner = PackageManagerRunner::new(
            Arc::clone(platform),
            Some(Arc::clone(launcher)),
            executable_search_directories.map(|s| s.to_vec()),
        );
        let (executable, leading_args) = runner.resolve_command(PackageManagerKind::Pnpm)?;
        let mut env = runner.environment_for(&executable);
        if let Some(pnpm_home) = Self::non_empty_env("PNPM_HOME", platform.as_ref()) {
            env.insert("PNPM_HOME".to_string(), pnpm_home);
        }
        if let Some(xdg_data) = Self::non_empty_env("XDG_DATA_HOME", platform.as_ref()) {
            env.insert("XDG_DATA_HOME".to_string(), xdg_data);
        }
        let mut args = leading_args;
        args.push("store".to_string());
        args.push("path".to_string());
        let result = launcher.run(
            &executable,
            &args,
            &env,
            Self::PNPM_PROBE_TIMEOUT,
            Self::PNPM_PROBE_OUTPUT_LIMIT,
        )?;
        if !result.succeeded() {
            return None;
        }
        let line = result
            .standard_output
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())?;
        if !PlatformPath::is_absolute(line) {
            return None;
        }
        Some((PathBuf::from(line), line.to_string()))
    }

    fn resolve_homebrew_cache_path(platform: &dyn PlatformAdapter) -> (PathBuf, Option<String>) {
        if let Some(override_val) = Self::non_empty_env("HOMEBREW_CACHE", platform) {
            return (PathBuf::from(&override_val), Some(override_val));
        }
        let path = match platform.platform() {
            PlatformKind::Macos => Self::macos_caches_path(platform).join("Homebrew"),
            PlatformKind::Linux => Self::xdg_cache_path(platform).join("Homebrew"),
            PlatformKind::Windows => Self::local_app_data_path(platform).join("Homebrew"),
        };
        (path, None)
    }

    fn resolve_pip_cache_path(platform: &dyn PlatformAdapter) -> (PathBuf, Option<String>) {
        if let Some(override_val) = Self::non_empty_env("PIP_CACHE_DIR", platform) {
            return (PathBuf::from(&override_val), Some(override_val));
        }
        let path = match platform.platform() {
            PlatformKind::Macos => Self::macos_caches_path(platform).join("pip"),
            PlatformKind::Linux => Self::xdg_cache_path(platform).join("pip"),
            PlatformKind::Windows => Self::local_app_data_path(platform).join("pip/Cache"),
        };
        (path, Self::shared_cache_root_override(platform))
    }

    fn resolve_npm_candidates(platform: &dyn PlatformAdapter) -> Vec<DevCacheCandidateSpec> {
        let custom_override = Self::non_empty_env("npm_config_cache", platform)
            .or_else(|| Self::non_empty_env("NPM_CONFIG_CACHE", platform));
        let root_path = if let Some(ref custom) = custom_override {
            PathBuf::from(custom)
        } else {
            match platform.platform() {
                PlatformKind::Macos | PlatformKind::Linux => platform.home_directory().join(".npm"),
                PlatformKind::Windows => Self::local_app_data_path(platform).join("npm-cache"),
            }
        };
        let raw_env_path = custom_override.or_else(|| {
            if platform.platform() == PlatformKind::Windows {
                Self::shared_cache_root_override(platform)
            } else {
                None
            }
        });
        ["_cacache", "_npx", "_logs"]
            .iter()
            .map(|sub| DevCacheCandidateSpec {
                id: format!("devcache:npm:{sub}"),
                tool_id: DevCacheToolID::Npm,
                tool_name: "npm".to_string(),
                sub_label_key: Some((*sub).to_string()),
                project_name: None,
                project_root_path: None,
                ecosystem: DevCacheEcosystem::Javascript,
                scope: DevCacheScope::GlobalCache,
                cache_path: root_path.join(sub),
                action_kind: DevCacheActionKind::TrashDirectory,
                executable_name: None,
                prune_arguments: Vec::new(),
                process_names: vec!["npm".to_string()],
                preserved_env_keys: Vec::new(),
                raw_env_path: raw_env_path.clone(),
            })
            .collect()
    }

    fn resolve_yarn_cache_path(platform: &dyn PlatformAdapter) -> (PathBuf, Option<String>) {
        if let Some(override_val) = Self::non_empty_env("YARN_CACHE_FOLDER", platform) {
            return (PathBuf::from(&override_val), Some(override_val));
        }
        let path = match platform.platform() {
            PlatformKind::Macos => Self::macos_caches_path(platform).join("Yarn"),
            PlatformKind::Linux => Self::xdg_cache_path(platform).join("yarn"),
            PlatformKind::Windows => Self::local_app_data_path(platform).join("Yarn/Cache"),
        };
        (path, Self::shared_cache_root_override(platform))
    }

    fn resolve_bun_cache_path(platform: &dyn PlatformAdapter) -> (PathBuf, Option<String>) {
        if let Some(override_val) = Self::non_empty_env("BUN_INSTALL_CACHE_DIR", platform) {
            return (PathBuf::from(&override_val), Some(override_val));
        }
        if let Some(bun_install) = Self::non_empty_env("BUN_INSTALL", platform) {
            let path = PathBuf::from(&bun_install).join("install/cache");
            return (path, Some(bun_install));
        }
        (platform.home_directory().join(".bun/install/cache"), None)
    }

    fn resolve_cargo_global_candidates(
        platform: &dyn PlatformAdapter,
    ) -> Vec<DevCacheCandidateSpec> {
        let custom_override = Self::non_empty_env("CARGO_HOME", platform);
        let cargo_home = match custom_override {
            Some(ref custom) => PathBuf::from(custom),
            None => platform.home_directory().join(".cargo"),
        };

        [
            ("registry-cache", "registry/cache"),
            ("registry-src", "registry/src"),
            ("git-db", "git/db"),
            ("git-checkouts", "git/checkouts"),
        ]
        .iter()
        .map(|(suffix, rel)| DevCacheCandidateSpec {
            id: format!("devcache:cargo:{suffix}"),
            tool_id: DevCacheToolID::Cargo,
            tool_name: "Cargo".to_string(),
            sub_label_key: Some((*suffix).to_string()),
            project_name: None,
            project_root_path: None,
            ecosystem: DevCacheEcosystem::Rust,
            scope: DevCacheScope::GlobalCache,
            cache_path: cargo_home.join(rel),
            action_kind: DevCacheActionKind::TrashDirectory,
            executable_name: None,
            prune_arguments: Vec::new(),
            process_names: vec![
                "cargo".to_string(),
                "rustc".to_string(),
                "rust-analyzer".to_string(),
            ],
            preserved_env_keys: Vec::new(),
            raw_env_path: custom_override.clone(),
        })
        .collect()
    }

    /// A path override identifies a location, so verify the disposable layout before moving anything there to Trash.
    pub fn has_verified_custom_trash_layout(
        candidate: &DevCacheCandidateSpec,
        platform: &dyn PlatformAdapter,
    ) -> bool {
        if candidate.action_kind != DevCacheActionKind::TrashDirectory
            || candidate.raw_env_path.is_none()
        {
            return true;
        }
        let root = &candidate.cache_path;
        if !matches!(platform.identity(root), Ok(id) if id.kind == FileKind::Directory) {
            return false;
        }
        let Ok(entries) = platform.contents_of_directory(root) else {
            return false;
        };
        if entries.is_empty() {
            return true;
        }

        match candidate.tool_id {
            DevCacheToolID::Pip => {
                const CACHE_DIRS: &[&str] = &["http", "http-v2", "wheels", "selfcheck"];
                let has_dir = entries.iter().any(|e| {
                    let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(e));
                    CACHE_DIRS.contains(&name.as_str())
                });
                has_dir
                    && entries.iter().all(|e| {
                        let name =
                            PlatformPath::last_path_component(&PlatformPath::normalize_path(e));
                        let kind = platform.identity(e).ok().map(|i| i.kind);
                        if CACHE_DIRS.contains(&name.as_str()) {
                            kind == Some(FileKind::Directory)
                        } else {
                            name == "CACHEDIR.TAG" && kind == Some(FileKind::Regular)
                        }
                    })
            }
            DevCacheToolID::Npm => {
                let root_name =
                    PlatformPath::last_path_component(&PlatformPath::normalize_path(root));
                entries.iter().all(|e| {
                    let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(e));
                    let kind = platform.identity(e).ok().map(|i| i.kind);
                    match root_name.as_str() {
                        "_cacache" => {
                            kind == Some(FileKind::Directory)
                                && matches!(name.as_str(), "content-v2" | "index-v5" | "tmp")
                        }
                        "_npx" => {
                            kind == Some(FileKind::Directory)
                                && Self::is_lower_hex16(&name)
                                && matches!(
                                    platform.identity(&e.join("package.json")),
                                    Ok(id) if id.kind == FileKind::Regular
                                )
                        }
                        "_logs" => {
                            kind == Some(FileKind::Regular) && Self::is_npm_debug_log_name(&name)
                        }
                        _ => false,
                    }
                })
            }
            DevCacheToolID::Yarn => {
                let versioned = root.join("v6");
                if entries.len() == 1
                    && PlatformPath::last_path_component(&PlatformPath::normalize_path(&entries[0]))
                        == "v6"
                    && matches!(platform.identity(&versioned), Ok(id) if id.kind == FileKind::Directory)
                {
                    if let Ok(packages) = platform.contents_of_directory(&versioned) {
                        return Self::is_yarn_classic_cache(&packages, platform);
                    }
                }
                Self::is_yarn_classic_cache(&entries, platform)
                    || entries.iter().all(|e| {
                        let name =
                            PlatformPath::last_path_component(&PlatformPath::normalize_path(e));
                        Self::is_yarn_berry_archive_name(&name)
                            && matches!(platform.identity(e), Ok(id) if id.kind == FileKind::Regular)
                    })
            }
            DevCacheToolID::Bun => {
                let mut has_package = false;
                for e in &entries {
                    let kind = platform.identity(e).ok().map(|i| i.kind);
                    let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(e));
                    if kind == Some(FileKind::Regular) && PlatformPath::path_extension(&name) == "npm"
                    {
                        continue;
                    }
                    if kind != Some(FileKind::Directory)
                        || !Self::is_bun_package_directory_name(&name)
                        || !matches!(
                            platform.identity(&e.join("package.json")),
                            Ok(id) if id.kind == FileKind::Regular
                        )
                    {
                        return false;
                    }
                    has_package = true;
                }
                has_package
            }
            DevCacheToolID::Cargo => {
                let Some(parent) = root.parent() else {
                    return false;
                };
                if !matches!(platform.identity(parent), Ok(id) if id.kind == FileKind::Directory) {
                    return false;
                }
                let tag = parent.join("CACHEDIR.TAG");
                let Some(mut reader) = platform.open_read_only_regular_file(&tag) else {
                    return false;
                };
                const SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";
                reader.read_up_to(SIGNATURE.len()).as_deref() == Some(SIGNATURE)
            }
            DevCacheToolID::Uv
            | DevCacheToolID::Pnpm
            | DevCacheToolID::Homebrew
            | DevCacheToolID::CargoTarget => false,
        }
    }

    fn is_yarn_classic_cache(entries: &[PathBuf], platform: &dyn PlatformAdapter) -> bool {
        let has_npm = entries.iter().any(|e| {
            PlatformPath::last_path_component(&PlatformPath::normalize_path(e)).starts_with("npm-")
        });
        has_npm
            && entries.iter().all(|e| {
                if !matches!(platform.identity(e), Ok(id) if id.kind == FileKind::Directory) {
                    return false;
                }
                let name = PlatformPath::last_path_component(&PlatformPath::normalize_path(e));
                if name == ".tmp" {
                    return true;
                }
                name.starts_with("npm-")
                    && matches!(
                        platform.identity(&e.join("node_modules")),
                        Ok(id) if id.kind == FileKind::Directory
                    )
            })
    }

    fn is_lower_hex16(name: &str) -> bool {
        name.len() == 16
            && name
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    fn is_npm_debug_log_name(name: &str) -> bool {
        let Some(stem) = name.strip_suffix(".log") else {
            return false;
        };
        let digits = stem
            .bytes()
            .rev()
            .take_while(|b| b.is_ascii_digit())
            .count();
        digits > 0 && stem[..stem.len() - digits].ends_with("-debug-")
    }

    fn is_yarn_berry_archive_name(name: &str) -> bool {
        if name.contains('\n') {
            return false;
        }
        let Some(stem) = name.strip_suffix(".zip") else {
            return false;
        };
        let mut search_from = 0usize;
        let mut after_npm_digit: Option<&str> = None;
        while let Some(rel) = stem[search_from..].find("-npm-") {
            let after_lit = search_from + rel + 5;
            if let Some(&b) = stem.as_bytes().get(after_lit) {
                if b.is_ascii_digit() {
                    after_npm_digit = Some(&stem[after_lit + 1..]);
                    break;
                }
            }
            search_from = after_lit;
        }
        let Some(tail) = after_npm_digit else {
            return false;
        };

        let ends_with_dash_hex10 = |s: &str| -> bool {
            let bytes = s.as_bytes();
            bytes.len() >= 11
                && bytes[bytes.len() - 11] == b'-'
                && bytes[bytes.len() - 10..]
                    .iter()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
        };

        if ends_with_dash_hex10(tail) {
            return true;
        }
        let Some((prefix, opt_suffix)) = tail.rsplit_once('-') else {
            return false;
        };
        !opt_suffix.is_empty()
            && opt_suffix
                .bytes()
                .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase())
            && ends_with_dash_hex10(prefix)
    }

    fn is_bun_package_directory_name(name: &str) -> bool {
        if name.is_empty() || name.chars().any(char::is_whitespace) {
            return false;
        }
        let bytes = name.as_bytes();
        let consume_digits = |s: &[u8], start: usize| -> Option<usize> {
            let mut i = start;
            while i < s.len() && s[i].is_ascii_digit() {
                i += 1;
            }
            (i > start).then_some(i)
        };
        for idx in 1..bytes.len() {
            if bytes[idx] == b'@' {
                let ver = &bytes[idx + 1..];
                if let Some(after_major) = consume_digits(ver, 0) {
                    if ver.get(after_major) == Some(&b'.') {
                        if let Some(after_minor) = consume_digits(ver, after_major + 1) {
                            if ver.get(after_minor) == Some(&b'.') {
                                if let Some(after_patch) = consume_digits(ver, after_minor + 1) {
                                    let valid_rest = ver[after_patch..].iter().all(|&b| {
                                        b.is_ascii_alphanumeric()
                                            || matches!(b, b'@' | b'.' | b'+' | b'_' | b'-')
                                    });
                                    if valid_rest {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        false
    }
}
