use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::models::{LocalizedMessage, LocalizedParam};
use crate::platform::{PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath};
use crate::rules::{BuiltInDataProtection, DataProtectionKind};

const WINDOWS_VOLUME_DIRECTORIES: &[&str] = &[
    "windows",
    "programdata",
    "recovery",
    "boot",
    "$recycle.bin",
    "system volume information",
    "config.msi",
    "$winreagent",
    "perflogs",
    "msocache",
];

const WINDOWS_PROGRAM_FILES_DIRS: &[&str] = &["program files", "program files (x86)"];

fn is_protected_windows_program_files_subdir(name: &str) -> bool {
    matches!(
        name,
        "windowsapps"
            | "modifiablewindowsapps"
            | "common files"
            | "internet explorer"
            | "reference assemblies"
            | "msbuild"
    ) || name.starts_with("windows")
        || name.starts_with("microsoft")
}

const WINDOWS_REGISTRY_HIVES: &[&str] = &[
    "ntuser.dat",
    "ntuser.dat.log1",
    "ntuser.dat.log2",
    "usrclass.dat",
    "usrclass.dat.log1",
    "usrclass.dat.log2",
];

const WINDOWS_USER_FOLDERS: &[&str] = &[
    "Desktop",
    "Documents",
    "Downloads",
    "Pictures",
    "Music",
    "Videos",
    "Contacts",
    "Favorites",
    "Saved Games",
    "Searches",
    "Links",
];

const WINDOWS_APP_DATA_SUBTREES: &[&str] = &[
    "Microsoft",
    "Packages",
    "gnupg",
    "Google/Chrome",
    "Google/Chrome Beta",
    "Google/Chrome SxS",
    "Chromium",
    "Mozilla",
    "BraveSoftware",
    "Opera Software",
    "Vivaldi",
    "Yandex",
    "Tor Browser",
    "Arc",
    "zen",
    "1Password",
    "KeePass",
    "KeePassXC",
];

const LINUX_HOME_SUBTREES: &[&str] = &[
    ".mozilla",
    ".pki",
    ".password-store",
    ".cert",
    ".local/state/keyrings",
];

const LINUX_HOME_EXACT_ROOTS: &[&str] = &[".local", ".var", ".var/app", "snap"];

const LINUX_BROWSER_PROFILES: &[&str] = &[
    "chromium",
    "google-chrome",
    "google-chrome-beta",
    "google-chrome-unstable",
    "microsoft-edge",
    "microsoft-edge-beta",
    "BraveSoftware",
    "mozilla",
    "firefox",
    "vivaldi",
    "opera",
    "opera-beta",
    "torbrowser",
    "yandex-browser",
    "zen",
    "keepassxc",
    "1Password",
];

const LINUX_CONFIG_SYSTEM_SUBTREES: &[&str] = &[
    "keyring",
    "keyrings",
    "GnuPG",
    "systemd",
    "autostart",
    "dconf",
    "pulse",
    "pipewire",
];

const LINUX_DATA_SYSTEM_SUBTREES: &[&str] = &[
    "keyrings",
    "Trash",
    "kwalletd",
    "gnome-keyring",
    "flatpak",
    "applications",
    "gnupg",
    "systemd",
    "gvfs-metadata",
];

const FLATPAK_PROTECTED_APPS: &[&str] = &[
    "org.mozilla.firefox",
    "org.mozilla.firefoxdeveloperedition",
    "org.chromium.Chromium",
    "com.google.Chrome",
    "com.brave.Browser",
    "com.microsoft.Edge",
    "com.opera.Opera",
    "com.vivaldi.Vivaldi",
    "app.zen_browser.zen",
    "io.gitlab.librewolf-community",
    "org.keepassxc.KeePassXC",
    "com.onepassword.OnePassword",
];

const SNAP_PROTECTED_APPS: &[&str] = &[
    "firefox",
    "chromium",
    "brave",
    "opera",
    "vivaldi",
    "keepassxc",
    "1password",
];

const LINUX_EXACT_SYSTEM_ROOTS: &[&str] = &["/home", "/mnt", "/media"];

const LINUX_SYSTEM_ROOTS: &[&str] = &[
    "/proc",
    "/sys",
    "/run",
    "/boot",
    "/lib",
    "/lib32",
    "/lib64",
    "/root",
    "/snap",
    "/srv",
    "/lost+found",
    "/var/lib",
    "/var/cache",
    "/var/log",
    "/var/spool",
    "/var/run",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyViolation {
    pub reason: String,
    pub localized: LocalizedMessage,
}

/// Host-specific paths that stay outside scanning and cleanup, even after risk confirmation.
/// 1:1 port of Swift `PlatformSafetyPolicy`.
#[derive(Debug, Clone)]
pub struct PlatformSafetyPolicy {
    kind: PlatformKind,
    homes: HashSet<String>,
    protected_subtrees: Vec<String>,
    windows_program_files_roots: Vec<String>,
    overridable_client_subtrees: Vec<String>,
    always_blocked_exact_roots: HashSet<String>,
    uninstallable_client_roots: HashSet<String>,
    container_only_exact_roots: HashSet<String>,
}

impl PlatformSafetyPolicy {
    pub fn new(platform: &dyn PlatformAdapter, home: &Path) -> Self {
        let kind = platform.platform();
        let case_insensitive = kind == PlatformKind::Windows;

        let keys = |path: &Path| -> Vec<String> {
            let ancestor_resolved = PlatformPath::resolve_existing_ancestors(path, Some(platform));
            let symlink_resolved = platform.resolve_symlinks(path);
            #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
            let mut results: Vec<String> = [path.to_path_buf(), ancestor_resolved, symlink_resolved]
                .into_iter()
                .map(|p| PlatformPath::comparison_key(&PlatformPath::normalize_path(&p), case_insensitive))
                .collect();

            #[cfg(target_os = "macos")]
            {
                let snapshot = results.clone();
                for key in snapshot {
                    if key.starts_with("/var/") {
                        results.push(format!("/private{key}"));
                    } else if let Some(stripped) = key.strip_prefix("/private") {
                        if stripped.starts_with("/var/") {
                            results.push(stripped.to_string());
                        }
                    }
                }
            }

            results
        };

        let directories = |names: &[&str], root: &Path| -> Vec<PathBuf> {
            names.iter().map(|n| root.join(n)).collect()
        };

        let environment_paths = |names: &[&str]| -> Vec<PathBuf> {
            names
                .iter()
                .filter_map(|name| {
                    let val = platform.environment_variable(name)?;
                    if PlatformPath::is_absolute(&val) {
                        Some(PathBuf::from(val))
                    } else {
                        None
                    }
                })
                .collect()
        };

        let mut sensitive: Vec<PathBuf> = Vec::new();
        let mut win_program_files: Vec<PathBuf> = Vec::new();
        let mut client_subtrees: Vec<PathBuf> = Vec::new();
        let mut exact: Vec<PathBuf> = Vec::new();
        let mut client_roots: Vec<PathBuf> = Vec::new();
        let mut container_roots: Vec<PathBuf> = Vec::new();

        match kind {
            PlatformKind::Macos => {
                sensitive.push(platform.user_data_directory());
            }
            PlatformKind::Windows => {
                sensitive.extend(directories(WINDOWS_USER_FOLDERS, home));
                sensitive.extend(platform.protected_user_directories());
                sensitive.extend(environment_paths(&[
                    "SystemRoot",
                    "ProgramData",
                    "OneDrive",
                    "OneDriveConsumer",
                    "OneDriveCommercial",
                    "GNUPGHOME",
                ]));
                let pf_paths =
                    environment_paths(&["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]);
                exact.extend(pf_paths.iter().cloned());
                win_program_files.extend(pf_paths);
                sensitive.push(platform.user_data_directory());
                exact.push(home.join("AppData"));
                exact.push(home.join("AppData/LocalLow"));
                sensitive.push(home.join("AppData/LocalLow/Microsoft"));
                if let Some(roaming) = platform.resolve(PathPlaceholder::AppData) {
                    exact.push(roaming.clone());
                    sensitive.extend(directories(WINDOWS_APP_DATA_SUBTREES, &roaming));
                }
                if let Some(local) = platform.resolve(PathPlaceholder::LocalAppData) {
                    exact.push(local.clone());
                    exact.push(local.join("Programs"));
                    sensitive.extend(directories(WINDOWS_APP_DATA_SUBTREES, &local));
                }
            }
            PlatformKind::Linux => {
                sensitive.extend(directories(LINUX_HOME_SUBTREES, home));
                sensitive.extend(environment_paths(&["GNUPGHOME"]));
                sensitive.push(platform.user_data_directory());
                client_roots.extend(directories(LINUX_HOME_EXACT_ROOTS, home));
                if let Some(config) = platform.resolve(PathPlaceholder::XdgConfig) {
                    exact.push(config.clone());
                    sensitive.extend(directories(LINUX_BROWSER_PROFILES, &config));
                    sensitive.extend(directories(LINUX_CONFIG_SYSTEM_SUBTREES, &config));
                }
                if let Some(data) = platform.resolve(PathPlaceholder::XdgData) {
                    exact.push(data.clone());
                    sensitive.extend(directories(LINUX_DATA_SYSTEM_SUBTREES, &data));
                }
                if let Some(cache) = platform.resolve(PathPlaceholder::XdgCache) {
                    exact.push(cache);
                }
            }
        }

        for protection in BuiltInDataProtection::declarations() {
            if protection.platform != Some(kind) {
                continue;
            }
            let base = match protection.root {
                Some(root) => match platform.resolve(root) {
                    Some(resolved) => resolved,
                    None => continue,
                },
                None => home.to_path_buf(),
            };
            let url = base.join(&protection.path);
            match protection.kind {
                DataProtectionKind::PlatformClientRoot => client_roots.push(url),
                DataProtectionKind::PlatformContainerRoot => container_roots.push(url),
                DataProtectionKind::PlatformClientSubtree => client_subtrees.push(url),
                DataProtectionKind::HomeCleanupRoot
                | DataProtectionKind::HomeProtectedSubtree
                | DataProtectionKind::ConfigName
                | DataProtectionKind::DatabaseName => {}
            }
        }

        let dedup_keys = |paths: &[PathBuf]| -> Vec<String> {
            let set: HashSet<String> = paths.iter().flat_map(|p| keys(p)).collect();
            set.into_iter().collect()
        };

        Self {
            kind,
            homes: keys(home).into_iter().collect(),
            protected_subtrees: dedup_keys(&sensitive),
            windows_program_files_roots: dedup_keys(&win_program_files),
            overridable_client_subtrees: dedup_keys(&client_subtrees),
            always_blocked_exact_roots: exact.iter().flat_map(|p| keys(p)).collect(),
            uninstallable_client_roots: client_roots.iter().flat_map(|p| keys(p)).collect(),
            container_only_exact_roots: container_roots.iter().flat_map(|p| keys(p)).collect(),
        }
    }

    pub fn violation(&self, path: &str) -> Option<String> {
        self.violation_detail(path, false, false, false)
            .map(|d| d.reason)
    }

    pub fn violation_detail(
        &self,
        path: &str,
        allow_container_roots: bool,
        allow_client_data_override: bool,
        allow_uninstall_client_roots: bool,
    ) -> Option<PolicyViolation> {
        let key = if self.kind == PlatformKind::Windows {
            path.to_lowercase()
        } else {
            path.to_string()
        };

        if self.always_blocked_exact_roots.contains(&key)
            || self
                .protected_subtrees
                .iter()
                .any(|root| Self::is_within(&key, root))
        {
            return Some(PolicyViolation {
                reason: format!("系统、同步目录或用户数据受保护：{path}"),
                localized: LocalizedMessage::with_param(
                    "safety.platform.systemOrSyncProtected",
                    "path",
                    LocalizedParam::String(path.to_string()),
                ),
            });
        }

        if !allow_uninstall_client_roots && self.uninstallable_client_roots.contains(&key) {
            return Some(PolicyViolation {
                reason: format!("系统、同步目录或用户数据受保护：{path}"),
                localized: LocalizedMessage::with_param(
                    "safety.platform.systemOrSyncProtected",
                    "path",
                    LocalizedParam::String(path.to_string()),
                ),
            });
        }

        if !allow_client_data_override
            && self
                .overridable_client_subtrees
                .iter()
                .any(|root| Self::is_within(&key, root))
        {
            return Some(PolicyViolation {
                reason: format!("客户端核心数据目录受保护：{path}"),
                localized: LocalizedMessage::with_param(
                    "safety.platform.clientCoreDataProtected",
                    "path",
                    LocalizedParam::String(path.to_string()),
                ),
            });
        }

        if !allow_container_roots && self.container_only_exact_roots.contains(&key) {
            return Some(PolicyViolation {
                reason: format!("不能直接清理整个目录，请仅清理其中的具体日志或会话条目：{path}"),
                localized: LocalizedMessage::with_param(
                    "safety.platform.containerOnly",
                    "path",
                    LocalizedParam::String(path.to_string()),
                ),
            });
        }

        if !allow_uninstall_client_roots
            && self
                .windows_program_files_roots
                .iter()
                .any(|root| Self::is_within(&key, root))
        {
            return Some(PolicyViolation {
                reason: format!("系统、同步目录或用户数据受保护：{path}"),
                localized: LocalizedMessage::with_param(
                    "safety.platform.systemOrSyncProtected",
                    "path",
                    LocalizedParam::String(path.to_string()),
                ),
            });
        }

        match self.kind {
            PlatformKind::Windows => self.windows_violation(&key, allow_uninstall_client_roots),
            PlatformKind::Linux => self.linux_violation(&key),
            PlatformKind::Macos => None,
        }
    }

    fn windows_violation(
        &self,
        key: &str,
        allow_uninstall_client_roots: bool,
    ) -> Option<PolicyViolation> {
        if key.starts_with("//") {
            return Some(PolicyViolation {
                reason: "网络共享和设备路径不支持安全清理".to_string(),
                localized: LocalizedMessage::new("safety.windows.networkShare"),
            });
        }

        let has_drive = PlatformPath::has_windows_drive_prefix(key);
        let tail = if has_drive {
            &key[3.min(key.len())..]
        } else {
            key
        };
        let components: Vec<&str> = tail.split('/').filter(|s| !s.is_empty()).collect();

        if components.iter().any(|c| Self::invalid_windows_component(c)) {
            return Some(PolicyViolation {
                reason: "无效或保留的 Windows 路径".to_string(),
                localized: LocalizedMessage::new("safety.windows.invalidPath"),
            });
        }

        if let Some(&last) = components.last() {
            if WINDOWS_REGISTRY_HIVES.contains(&last) {
                return Some(PolicyViolation {
                    reason: "Windows 用户注册表配置单元受保护".to_string(),
                    localized: LocalizedMessage::new("safety.windows.registryHive"),
                });
            }
        }

        if has_drive {
            if let Some(&first) = components.first() {
                if WINDOWS_VOLUME_DIRECTORIES.contains(&first) {
                    return Some(PolicyViolation {
                        reason: "Windows 系统目录受保护".to_string(),
                        localized: LocalizedMessage::new("safety.windows.systemDir"),
                    });
                }
                if WINDOWS_PROGRAM_FILES_DIRS.contains(&first) {
                    let allowed_app_subdir = allow_uninstall_client_roots
                        && components.len() >= 2
                        && components
                            .get(1)
                            .is_some_and(|sub| !is_protected_windows_program_files_subdir(sub));
                    if !allowed_app_subdir {
                        return Some(PolicyViolation {
                            reason: "Windows 系统目录受保护".to_string(),
                            localized: LocalizedMessage::new("safety.windows.systemDir"),
                        });
                    }
                }
                if first == "users" && !self.is_within_any_home(key) {
                    return Some(PolicyViolation {
                        reason: "其他 Windows 用户配置受保护".to_string(),
                        localized: LocalizedMessage::new("safety.windows.otherUserProfile"),
                    });
                }
            }
        }

        if let Some(relative) = self.relative_to_home(key) {
            if let Some(first) = relative.split('/').find(|s| !s.is_empty()) {
                if first == "onedrive" || first.starts_with("onedrive - ") {
                    return Some(PolicyViolation {
                        reason: "OneDrive 同步目录受保护".to_string(),
                        localized: LocalizedMessage::new("safety.windows.oneDrive"),
                    });
                }
            }
        }

        None
    }

    fn linux_violation(&self, key: &str) -> Option<PolicyViolation> {
        if LINUX_EXACT_SYSTEM_ROOTS.contains(&key)
            || LINUX_SYSTEM_ROOTS
                .iter()
                .any(|root| Self::is_within(key, root))
        {
            return Some(PolicyViolation {
                reason: "Linux 系统目录受保护".to_string(),
                localized: LocalizedMessage::new("safety.linux.systemDir"),
            });
        }

        if key.starts_with("/home/") && !self.is_within_any_home(key) {
            return Some(PolicyViolation {
                reason: "其他 Linux 用户主目录受保护".to_string(),
                localized: LocalizedMessage::new("safety.linux.otherUserHome"),
            });
        }

        let relative = self.relative_to_home(key)?;
        let components: Vec<&str> = relative.split('/').filter(|s| !s.is_empty()).collect();

        if components.first() == Some(&"snap") {
            let is_root_boundary = components.len() <= 3
                || (components.len() == 4
                    && matches!(components[3], ".config" | ".cache" | ".local"))
                || (components.len() == 5
                    && components[3] == ".local"
                    && components[4] == "share");
            let is_protected_snap =
                components.len() >= 2 && SNAP_PROTECTED_APPS.contains(&components[1]);
            if is_root_boundary || is_protected_snap {
                return Some(PolicyViolation {
                    reason: "Snap 应用数据或浏览器配置受保护".to_string(),
                    localized: LocalizedMessage::new("safety.linux.snapProtected"),
                });
            }
        }

        if components.len() >= 3 && components[0] == ".var" && components[1] == "app" {
            if components.len() <= 4 || FLATPAK_PROTECTED_APPS.contains(&components[2]) {
                return Some(PolicyViolation {
                    reason: "Flatpak 应用数据或浏览器配置受保护".to_string(),
                    localized: LocalizedMessage::new("safety.linux.flatpakProtected"),
                });
            }
        }

        None
    }

    fn is_within_any_home(&self, key: &str) -> bool {
        self.homes.iter().any(|root| Self::is_within(key, root))
    }

    fn relative_to_home<'a>(&self, key: &'a str) -> Option<&'a str> {
        for home in &self.homes {
            if home.ends_with('/') {
                if let Some(rem) = key.strip_prefix(home.as_str()) {
                    return Some(rem);
                }
            } else if let Some(after_home) = key.strip_prefix(home.as_str()) {
                if let Some(rem) = after_home.strip_prefix('/') {
                    return Some(rem);
                }
            }
        }
        None
    }

    fn is_within(path: &str, root: &str) -> bool {
        if path == root {
            return true;
        }
        if root.ends_with('/') {
            path.starts_with(root)
        } else {
            path.strip_prefix(root)
                .is_some_and(|rest| rest.starts_with('/'))
        }
    }

    fn invalid_windows_component(component: &str) -> bool {
        if component.ends_with('.')
            || component.ends_with(' ')
            || component.chars().any(|c| ":*?<>|\"".contains(c))
        {
            return true;
        }
        let stem = component
            .split('.')
            .next()
            .unwrap_or(component)
            .trim_end_matches(' ');
        if matches!(stem, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$") {
            return true;
        }
        if let Some(suffix) = stem.strip_prefix("com").or_else(|| stem.strip_prefix("lpt")) {
            let mut chars = suffix.chars();
            if let (Some(ch), None) = (chars.next(), chars.next()) {
                return "123456789¹²³".contains(ch);
            }
        }
        false
    }
}
