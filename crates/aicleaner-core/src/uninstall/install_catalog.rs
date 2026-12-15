use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::platform::{PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath};
use crate::rules::INSTALL_CATALOG_JSON;

/// 卸载计划的数据层级。数值越大越接近「不可恢复的用户资产」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UninstallTier {
    /// 应用本体、用户级 CLI 二进制与包管理器包。
    App,
    /// 缓存、日志、临时文件与系统残留（偏好 plist、窗口恢复状态等）。
    Residual,
    /// 聊天会话、任务产出等用户数据。
    UserData,
    /// 配置、登录态、主数据库及客户端根目录（彻底清除）。
    Credentials,
}

impl UninstallTier {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Residual => "residual",
            Self::UserData => "userData",
            Self::Credentials => "credentials",
        }
    }

    pub const fn sort_rank(self) -> u8 {
        match self {
            Self::App => 0,
            Self::Residual => 1,
            Self::UserData => 2,
            Self::Credentials => 3,
        }
    }
}

/// 受控的包管理器集合。命令模板固定在 `PackageManagerRunner`，规则只能选择其中之一。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PackageManagerKind {
    Npm,
    Pnpm,
    Yarn,
    Bun,
    Brew,
    Pipx,
    Uv,
    Winget,
    Scoop,
}

impl PackageManagerKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Npm => "npm",
            Self::Pnpm => "pnpm",
            Self::Yarn => "yarn",
            Self::Bun => "bun",
            Self::Brew => "brew",
            Self::Pipx => "pipx",
            Self::Uv => "uv",
            Self::Winget => "winget",
            Self::Scoop => "scoop",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrewPackageKind {
    Formula,
    Cask,
}

impl BrewPackageKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Formula => "formula",
            Self::Cask => "cask",
        }
    }
}

/// 规则声明的包管理器包。包名在加载时校验，非法条目被丢弃。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InstallPackageSpec {
    pub id: String,
    pub display_name: String,
    pub manager: PackageManagerKind,
    pub name: String,
    pub brew_kind: Option<BrewPackageKind>,
    pub process_names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InstallAppSpec {
    pub id: String,
    pub display_name: String,
    pub paths: Vec<PathBuf>,
    pub bundle_id: Option<String>,
    pub process_names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InstallBinarySpec {
    pub id: String,
    pub display_name: String,
    pub paths: Vec<PathBuf>,
    pub process_names: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InstallResidueSpec {
    pub id: String,
    pub display_name: String,
    pub path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct InstallDataRootSpec {
    pub id: String,
    pub display_name: String,
    pub path: PathBuf,
    pub tier: UninstallTier,
}

/// 单个客户端在当前平台上解析后的安装位置声明（1:1 port of Swift `ClientInstallSpec`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientInstallSpec {
    pub profile_id: String,
    pub apps: Vec<InstallAppSpec>,
    pub packages: Vec<InstallPackageSpec>,
    pub binaries: Vec<InstallBinarySpec>,
    pub residues: Vec<InstallResidueSpec>,
    pub data_roots: Vec<InstallDataRootSpec>,
}

impl ClientInstallSpec {
    /// 用于运行中检测的 `.app` 路径前缀。
    pub fn app_paths(&self) -> Vec<PathBuf> {
        self.apps
            .iter()
            .flat_map(|app| app.paths.iter().cloned())
            .collect()
    }

    pub fn process_names(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for name in self
            .apps
            .iter()
            .flat_map(|a| a.process_names.iter())
            .chain(self.binaries.iter().flat_map(|b| b.process_names.iter()))
            .chain(self.packages.iter().flat_map(|p| p.process_names.iter()))
        {
            if seen.insert(name.as_str()) {
                out.push(name.clone());
            }
        }
        out
    }

    pub fn has_installable_artifacts(&self) -> bool {
        !self.apps.is_empty() || !self.packages.is_empty() || !self.binaries.is_empty()
    }

    pub fn has_any_entries(&self) -> bool {
        !self.apps.is_empty()
            || !self.packages.is_empty()
            || !self.binaries.is_empty()
            || !self.residues.is_empty()
            || !self.data_roots.is_empty()
    }
}

/// 按包管理器语义校验包名：
/// - `winget` 允许官方大小写混合的 `Publisher.Package` ID（至少包含一个 `.`，禁止 `/`、`@`、`..` 与空白）；
/// - `scoop` 仅允许小写包名（禁止 `/`、`@`、`..`）；
/// - 其余沿用 `is_valid_package_name`。
pub fn is_valid_package_name_for_manager(manager: PackageManagerKind, name: &str) -> bool {
    match manager {
        PackageManagerKind::Winget => {
            if name.is_empty() || name.chars().count() > 128 || name.contains("..") {
                return false;
            }
            let mut chars = name.chars();
            let Some(first) = chars.next() else {
                return false;
            };
            if !first.is_ascii_alphanumeric() {
                return false;
            }
            if !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            {
                return false;
            }
            let Some(dot) = name.find('.') else {
                return false;
            };
            dot > 0 && dot + 1 < name.len() && !name.ends_with('.')
        }
        PackageManagerKind::Scoop => {
            !name.contains('/') && !name.contains('@') && is_valid_package_name(name)
        }
        _ => is_valid_package_name(name),
    }
}

/// 只允许 `[@a-z0-9][a-z0-9._/-]*`，最多一个 `/`（且必须是 `@scope/name`），禁止 `..`。
/// Mirrors Swift `PackageManagerRunner.isValidPackageName`.
pub fn is_valid_package_name(name: &str) -> bool {
    if name.is_empty() || name.chars().count() > 128 {
        return false;
    }
    let is_lower_alnum = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let Some(first) = name.chars().next() else {
        return false;
    };
    if first != '@' && !is_lower_alnum(first) {
        return false;
    }
    for ch in name.chars() {
        if !(is_lower_alnum(ch) || matches!(ch, '@' | '.' | '_' | '-' | '/')) {
            return false;
        }
    }
    if name.contains("..") {
        return false;
    }
    let at_count = name.bytes().filter(|&b| b == b'@').count();
    if at_count > 1 || (at_count == 1 && !name.starts_with('@')) {
        return false;
    }
    let slashes = name.bytes().filter(|&b| b == b'/').count();
    if slashes > 1 {
        return false;
    }
    if slashes == 1 {
        if !name.starts_with('@') {
            return false;
        }
        let mut parts = name.split('/');
        let scope = parts.next().unwrap_or("");
        let pkg = parts.next().unwrap_or("");
        return scope.len() > 1 && !pkg.is_empty() && parts.next().is_none();
    }
    !name.starts_with('@')
}

/// 解码构建期校验过的内嵌安装规则，并按平台适配器解析为具体路径（1:1 port of Swift `InstallRuleCatalog`）。
pub struct InstallRuleCatalog;

impl InstallRuleCatalog {
    pub fn specs(platform: &dyn PlatformAdapter) -> HashMap<String, ClientInstallSpec> {
        let Ok(catalog) = serde_json::from_str::<RawInstallCatalogFile>(INSTALL_CATALOG_JSON) else {
            return HashMap::new();
        };
        let key = platform.platform().as_str();
        let Some(clients) = catalog.platforms.get(key) else {
            return HashMap::new();
        };
        let mut out = HashMap::new();
        for client in clients {
            let Some(ref profile_id) = client.profile_id else {
                continue;
            };
            out.entry(profile_id.clone())
                .or_insert_with(|| client.resolve(profile_id, platform, false));
        }
        out
    }

    /// 解码并校验插件清单中的单平台 `uninstall` 配置，复用与内置规则相同的路径占位符与包名白名单校验。
    pub fn decode_plugin_spec(
        profile_id: &str,
        raw_data: &[u8],
        platform: &dyn PlatformAdapter,
    ) -> Result<ClientInstallSpec, serde_json::Error> {
        let raw: RawClient = serde_json::from_slice(raw_data)?;
        Ok(raw.resolve(profile_id, platform, true))
    }
}

#[derive(Deserialize)]
struct RawInstallCatalogFile {
    platforms: HashMap<String, Vec<RawClient>>,
}

#[derive(Debug, Clone)]
struct RawPath {
    root: String,
    relative_path: String,
}

impl<'de> Deserialize<'de> for RawPath {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        match value {
            Value::String(raw) => {
                if let Some((root, relative_path)) = parse_placeholder_path(&raw) {
                    Ok(Self {
                        root,
                        relative_path,
                    })
                } else {
                    Ok(Self {
                        root: String::new(),
                        relative_path: String::new(),
                    })
                }
            }
            Value::Object(map) => {
                let root = map
                    .get("root")
                    .and_then(Value::as_str)
                    .ok_or_else(|| serde::de::Error::missing_field("root"))?
                    .to_string();
                let relative_path = map
                    .get("relativePath")
                    .and_then(Value::as_str)
                    .ok_or_else(|| serde::de::Error::missing_field("relativePath"))?
                    .to_string();
                Ok(Self {
                    root,
                    relative_path,
                })
            }
            _ => Err(serde::de::Error::custom(
                "install path must be a placeholder string or {root, relativePath} object",
            )),
        }
    }
}

impl RawPath {
    fn resolve(&self, platform: &dyn PlatformAdapter) -> Option<PathBuf> {
        if self.root.is_empty() {
            return None;
        }
        let placeholder = parse_path_placeholder(&self.root)?;
        let base = platform.resolve(placeholder)?;
        if !is_safe_install_relative_path(&self.relative_path, platform.platform()) {
            return None;
        }
        let normalized = PlatformPath::normalize_path(&base.join(&self.relative_path));
        Some(PlatformPath::to_path_buf(&normalized))
    }
}

pub(crate) fn parse_path_placeholder(raw: &str) -> Option<PathPlaceholder> {
    match raw {
        "home" => Some(PathPlaceholder::Home),
        "tmp" => Some(PathPlaceholder::Tmp),
        "appSupport" => Some(PathPlaceholder::AppSupport),
        "caches" => Some(PathPlaceholder::Caches),
        "logs" => Some(PathPlaceholder::Logs),
        "applications" => Some(PathPlaceholder::Applications),
        "appData" => Some(PathPlaceholder::AppData),
        "localAppData" => Some(PathPlaceholder::LocalAppData),
        "xdgConfig" => Some(PathPlaceholder::XdgConfig),
        "xdgCache" => Some(PathPlaceholder::XdgCache),
        "xdgData" => Some(PathPlaceholder::XdgData),
        _ => None,
    }
}

pub(crate) fn parse_placeholder_path(raw: &str) -> Option<(String, String)> {
    let rest = raw.strip_prefix('{')?;
    let close_idx = rest.find('}')?;
    let root = &rest[..close_idx];
    if root.is_empty() || !root.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    let after_brace = &rest[close_idx + 1..];
    let rel = after_brace.strip_prefix('/')?;
    if rel.is_empty() {
        return None;
    }
    Some((root.to_string(), rel.to_string()))
}

fn is_safe_install_relative_path(relative_path: &str, platform: PlatformKind) -> bool {
    if relative_path.is_empty() {
        return false;
    }
    let components: Vec<&str> = relative_path.split('/').collect();
    if components.is_empty() {
        return false;
    }
    for component in components {
        if component.is_empty() || component == "." || component == ".." {
            return false;
        }
        for b in component.bytes() {
            if b < 0x20 || matches!(b, b'~' | b'\\' | b'{' | b'}' | b':' | b'*') {
                return false;
            }
        }
        if platform == PlatformKind::Windows {
            if component.ends_with(' ') || component.ends_with('.') {
                return false;
            }
            for b in component.bytes() {
                if matches!(b, b'?' | b'<' | b'>' | b'|' | b'"') {
                    return false;
                }
            }
        }
    }
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawApp {
    id: String,
    display_name: String,
    paths: Vec<RawPath>,
    #[serde(default)]
    bundle_id: Option<String>,
    #[serde(default)]
    process_names: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPackage {
    id: String,
    display_name: String,
    manager: PackageManagerKind,
    name: String,
    #[serde(default)]
    kind: Option<BrewPackageKind>,
    #[serde(default)]
    process_names: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBinary {
    id: String,
    display_name: String,
    paths: Vec<RawPath>,
    #[serde(default)]
    process_names: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawResidue {
    id: String,
    display_name: String,
    path: RawPath,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDataRoot {
    id: String,
    display_name: String,
    path: RawPath,
    tier: UninstallTier,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawClient {
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    apps: Option<Vec<RawApp>>,
    #[serde(default)]
    packages: Option<Vec<RawPackage>>,
    #[serde(default)]
    binaries: Option<Vec<RawBinary>>,
    #[serde(default)]
    residues: Option<Vec<RawResidue>>,
    #[serde(default)]
    data_roots: Option<Vec<RawDataRoot>>,
}

impl RawClient {
    fn is_valid_entry_id(id: &str) -> bool {
        let bytes = id.as_bytes();
        if bytes.is_empty() {
            return false;
        }
        let first = bytes[0];
        if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
            return false;
        }
        bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }

    fn resolve(
        &self,
        profile_id: &str,
        platform: &dyn PlatformAdapter,
        enforce_plugin_constraints: bool,
    ) -> ClientInstallSpec {
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut claim = |id: &str, display_name: &str| -> bool {
            if id.is_empty() || display_name.is_empty() {
                return false;
            }
            if enforce_plugin_constraints && !Self::is_valid_entry_id(id) {
                return false;
            }
            seen_ids.insert(id.to_string())
        };

        let resolved_apps: Vec<InstallAppSpec> = self
            .apps
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter_map(|app| {
                let paths: Vec<PathBuf> = app
                    .paths
                    .iter()
                    .filter_map(|raw_path| {
                        if platform.platform() == PlatformKind::Macos
                            && !raw_path.relative_path.ends_with(".app")
                        {
                            return None;
                        }
                        raw_path.resolve(platform)
                    })
                    .collect();
                if paths.is_empty() || !claim(&app.id, &app.display_name) {
                    return None;
                }
                Some(InstallAppSpec {
                    id: app.id.clone(),
                    display_name: app.display_name.clone(),
                    paths,
                    bundle_id: app.bundle_id.clone(),
                    process_names: app.process_names.clone().unwrap_or_default(),
                })
            })
            .collect();

        let resolved_packages: Vec<InstallPackageSpec> = self
            .packages
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter_map(|package| {
                if !is_valid_package_name_for_manager(package.manager, &package.name) {
                    return None;
                }
                if (package.manager == PackageManagerKind::Brew) != package.kind.is_some() {
                    return None;
                }
                if !claim(&package.id, &package.display_name) {
                    return None;
                }
                Some(InstallPackageSpec {
                    id: package.id.clone(),
                    display_name: package.display_name.clone(),
                    manager: package.manager,
                    name: package.name.clone(),
                    brew_kind: package.kind,
                    process_names: package.process_names.clone().unwrap_or_default(),
                })
            })
            .collect();

        let resolved_binaries: Vec<InstallBinarySpec> = self
            .binaries
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter_map(|binary| {
                let paths: Vec<PathBuf> = binary
                    .paths
                    .iter()
                    .filter_map(|p| p.resolve(platform))
                    .collect();
                if paths.is_empty() || !claim(&binary.id, &binary.display_name) {
                    return None;
                }
                Some(InstallBinarySpec {
                    id: binary.id.clone(),
                    display_name: binary.display_name.clone(),
                    paths,
                    process_names: binary.process_names.clone().unwrap_or_default(),
                })
            })
            .collect();

        let resolved_residues: Vec<InstallResidueSpec> = self
            .residues
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter_map(|residue| {
                let path = residue.path.resolve(platform)?;
                if !claim(&residue.id, &residue.display_name) {
                    return None;
                }
                Some(InstallResidueSpec {
                    id: residue.id.clone(),
                    display_name: residue.display_name.clone(),
                    path,
                })
            })
            .collect();

        let resolved_data_roots: Vec<InstallDataRootSpec> = self
            .data_roots
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter_map(|root| {
                if !matches!(
                    root.tier,
                    UninstallTier::UserData | UninstallTier::Credentials
                ) {
                    return None;
                }
                let path = root.path.resolve(platform)?;
                if !claim(&root.id, &root.display_name) {
                    return None;
                }
                Some(InstallDataRootSpec {
                    id: root.id.clone(),
                    display_name: root.display_name.clone(),
                    path,
                    tier: root.tier,
                })
            })
            .collect();

        ClientInstallSpec {
            profile_id: profile_id.to_string(),
            apps: resolved_apps,
            packages: resolved_packages,
            binaries: resolved_binaries,
            residues: resolved_residues,
            data_roots: resolved_data_roots,
        }
    }
}
