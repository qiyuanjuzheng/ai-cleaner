pub mod path;
#[cfg(unix)]
mod posix;
#[cfg(windows)]
pub(crate) mod windows;

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

pub use path::PlatformPath;

/// Target operating system kind matching `protocol/rules-v1.schema.json` and `rpc-v1.schema.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlatformKind {
    Macos,
    Windows,
    Linux,
}

impl PlatformKind {
    pub const fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self::Macos
        }
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Self::Linux
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Macos => "macos",
            Self::Windows => "windows",
            Self::Linux => "linux",
        }
    }
}

/// Cross-platform path placeholders aligned with ADR-0001 §5 / §8.2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PathPlaceholder {
    Home,
    Tmp,
    AppSupport,
    Caches,
    Logs,
    Applications,
    AppData,
    LocalAppData,
    XdgConfig,
    XdgCache,
    XdgData,
}

/// Cross-platform user principal (POSIX UID or Windows SID string).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Principal {
    Uid(u32),
    Sid(String),
}

/// Filesystem node kind (never follows symlinks or Windows reparse points).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileKind {
    Regular,
    Directory,
    Symlink,
    ReparsePoint { tag: u32 },
    Fifo,
    Socket,
    Device,
    Other,
}

impl FileKind {
    pub const fn is_special_node(self) -> bool {
        matches!(self, Self::Fifo | Self::Socket | Self::Device)
    }

    pub const fn is_link_or_reparse_point(self) -> bool {
        matches!(self, Self::Symlink | Self::ReparsePoint { .. })
    }
}

/// Nanosecond-precision Unix timestamp for TOCTOU snapshot comparison.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FileTimestamp {
    pub seconds: i64,
    pub nanoseconds: i32,
}

impl FileTimestamp {
    pub const fn new(seconds: i64, nanoseconds: i32) -> Self {
        Self {
            seconds,
            nanoseconds,
        }
    }

    pub const fn from_secs(seconds: i64) -> Self {
        Self {
            seconds,
            nanoseconds: 0,
        }
    }

    pub fn now() -> Self {
        match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
            Ok(d) => Self {
                seconds: d.as_secs() as i64,
                nanoseconds: d.subsec_nanos() as i32,
            },
            Err(err) => {
                let d = err.duration();
                let secs = d.as_secs() as i64;
                let nanos = d.subsec_nanos() as i32;
                if nanos == 0 {
                    Self {
                        seconds: -secs,
                        nanoseconds: 0,
                    }
                } else {
                    Self {
                        seconds: -secs - 1,
                        nanoseconds: 1_000_000_000 - nanos,
                    }
                }
            }
        }
    }

    pub const fn adding_secs(self, delta_seconds: i64) -> Self {
        Self {
            seconds: self.seconds.saturating_add(delta_seconds),
            nanoseconds: self.nanoseconds,
        }
    }

    pub fn as_secs_f64(self) -> f64 {
        self.seconds as f64 + (self.nanoseconds as f64 / 1_000_000_000.0)
    }
}

/// Read-only filesystem node identity snapshot (never traverses symlinks or reparse points).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FileIdentity {
    pub kind: FileKind,
    pub owner: Option<Principal>,
    pub volume_id: u64,
    pub file_id: u64,
    pub file_id_high: u64,
    pub size: i64,
    pub modified_timestamp: FileTimestamp,
    pub changed_timestamp: Option<FileTimestamp>,
    pub created_timestamp: Option<FileTimestamp>,
    pub is_hidden_or_system: bool,
    pub link_count: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DiskCapacity {
    pub total: i64,
    pub available: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TemporaryRoots {
    /// macOS `/private/tmp`, Linux `/tmp`, Windows `None` (`%SystemRoot%\Temp` is never scanned).
    pub shared: Option<PathBuf>,
    /// User-private temp root.
    pub user: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrashOutcome {
    Trashed { location: Option<PathBuf> },
}

/// Trash error classification: when safe recycling is impossible, callers MUST return
/// `TrashError::Unavailable` and NEVER degrade to permanent deletion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrashError {
    Unavailable(String),
    Failed(String),
}

impl fmt::Display for TrashError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(msg) | Self::Failed(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for TrashError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlatformFileError {
    NotFound(String),
    AccessDenied(String),
    IoError { path: String, code: i32 },
}

impl fmt::Display for PlatformFileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(p) => write!(f, "路径不存在：{p}"),
            Self::AccessDenied(p) => write!(f, "无权访问路径：{p}"),
            Self::IoError { path, code } => write!(f, "读取文件信息失败（错误码 {code}）：{path}"),
        }
    }
}

impl std::error::Error for PlatformFileError {}

/// Read-only regular file stream opened without following symlinks or reparse points.
pub trait ReadOnlyFileReader: Send {
    fn read_up_to(&mut self, count: usize) -> Option<Vec<u8>>;
    fn seek_to_end(&mut self) -> Option<u64>;
    fn seek_to_offset(&mut self, offset: u64) -> bool;
}

/// Core platform abstraction (ADR-0001 §5).
pub trait PlatformAdapter: Send + Sync {
    fn platform(&self) -> PlatformKind;
    fn home_directory(&self) -> PathBuf;
    fn current_principal(&self) -> Principal;
    fn self_identifiers(&self) -> Vec<String>;

    fn resolve(&self, placeholder: PathPlaceholder) -> Option<PathBuf>;
    fn user_data_directory(&self) -> PathBuf;
    fn temporary_roots(&self) -> TemporaryRoots;

    /// Reads node identity without following symlinks or Windows reparse points.
    fn identity(&self, path: &Path) -> Result<FileIdentity, PlatformFileError>;
    fn disk_capacity(&self, path: &Path) -> Option<DiskCapacity>;

    /// Moves `path` to OS Trash / Recycle Bin. Never permanently deletes.
    fn move_to_trash(&self, path: &Path) -> Result<TrashOutcome, TrashError>;

    fn paths_are_case_insensitive(&self) -> bool {
        self.platform() != PlatformKind::Linux
    }

    fn startup_volume_path(&self) -> PathBuf {
        match self.platform() {
            PlatformKind::Macos => PathBuf::from("/System/Volumes/Data"),
            PlatformKind::Linux => PathBuf::from("/"),
            PlatformKind::Windows => {
                let norm = PlatformPath::normalize_path(&self.home_directory());
                if PlatformPath::has_windows_drive_prefix(&norm) {
                    PlatformPath::to_path_buf(&norm[..3])
                } else {
                    PathBuf::from(r"C:\")
                }
            }
        }
    }

    fn protected_user_directories(&self) -> Vec<PathBuf> {
        Vec::new()
    }

    fn current_executable_path(&self) -> Option<PathBuf> {
        None
    }

    fn environment_variable(&self, _name: &str) -> Option<String> {
        None
    }

    fn has_active_file_lock(&self, _path: &Path) -> bool {
        false
    }

    fn resolve_symlinks(&self, path: &Path) -> PathBuf {
        PlatformPath::to_path_buf(&PlatformPath::normalize_path(path))
    }

    fn read_link(&self, _path: &Path) -> Option<String> {
        None
    }

    fn volume_is_case_sensitive(&self, _path: &Path) -> bool {
        !self.paths_are_case_insensitive()
    }

    fn contents_of_directory(&self, path: &Path) -> Result<Vec<PathBuf>, PlatformFileError>;

    fn open_read_only_regular_file(&self, path: &Path) -> Option<Box<dyn ReadOnlyFileReader>>;
}

/// Exclusive advisory/OS lock on `<userDataDirectory>/core.lock`.
pub struct DataDirectoryLock {
    #[cfg(unix)]
    _inner: posix::PosixLockHandle,
    #[cfg(windows)]
    _inner: windows::WinLockHandle,
}

impl DataDirectoryLock {
    pub fn acquire(directory: &Path) -> Result<Self, PlatformFileError> {
        std::fs::create_dir_all(directory).map_err(|e| PlatformFileError::IoError {
            path: PlatformPath::file_system_path(directory),
            code: e.raw_os_error().unwrap_or(-1),
        })?;
        Self::acquire_at(&directory.join("core.lock"))
    }

    pub fn acquire_at(lock_path: &Path) -> Result<Self, PlatformFileError> {
        if let Some(parent) = lock_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| PlatformFileError::IoError {
                path: PlatformPath::file_system_path(parent),
                code: e.raw_os_error().unwrap_or(-1),
            })?;
        }
        #[cfg(unix)]
        {
            let _inner = posix::acquire_data_directory_lock(lock_path)?;
            Ok(Self { _inner })
        }
        #[cfg(windows)]
        {
            let _inner = windows::acquire_data_directory_lock(lock_path)?;
            Ok(Self { _inner })
        }
    }
}

/// Native OS platform adapter for the current host.
#[derive(Debug, Clone, Copy, Default)]
pub struct HostPlatformAdapter;

impl HostPlatformAdapter {
    pub const fn new() -> Self {
        Self
    }

    /// Resolves the raw OS canonical path (`realpath` / `GetFinalPathNameByHandleW`) without
    /// macOS `/private` stripping — used where OS APIs like `SQLITE_OPEN_NOFOLLOW` require
    /// symlink-free ancestor components (1:1 with Swift `HostPlatformAdapter.canonicalURL`).
    pub fn canonical_path(path: &Path) -> Option<PathBuf> {
        #[cfg(unix)]
        {
            posix::resolve_real_path(path)
        }
        #[cfg(windows)]
        {
            windows::resolve_real_path(path)
        }
    }

    pub fn processor_count() -> usize {
        #[cfg(unix)]
        {
            posix::processor_count()
        }
        #[cfg(windows)]
        {
            windows::processor_count()
        }
    }

    pub fn is_executable_file(path: &Path) -> bool {
        #[cfg(unix)]
        {
            posix::is_executable_file(path)
        }
        #[cfg(windows)]
        {
            windows::is_executable_file(path)
        }
    }
}

impl PlatformAdapter for HostPlatformAdapter {
    fn platform(&self) -> PlatformKind {
        PlatformKind::current()
    }

    fn home_directory(&self) -> PathBuf {
        #[cfg(unix)]
        {
            posix::home_directory()
        }
        #[cfg(windows)]
        {
            windows::home_directory()
        }
    }

    fn current_principal(&self) -> Principal {
        #[cfg(unix)]
        {
            posix::current_principal()
        }
        #[cfg(windows)]
        {
            windows::current_principal()
        }
    }

    fn self_identifiers(&self) -> Vec<String> {
        vec![
            "com.qiyuanjuzheng.ai-cleaner".to_string(),
            "ai-cleaner".to_string(),
            "aicleaner".to_string(),
        ]
    }

    fn resolve(&self, placeholder: PathPlaceholder) -> Option<PathBuf> {
        #[cfg(unix)]
        {
            posix::resolve_placeholder(self, placeholder)
        }
        #[cfg(windows)]
        {
            windows::resolve_placeholder(self, placeholder)
        }
    }

    fn user_data_directory(&self) -> PathBuf {
        match self.platform() {
            PlatformKind::Macos => self
                .resolve(PathPlaceholder::AppSupport)
                .unwrap_or_else(|| self.home_directory())
                .join("AICleaner"),
            PlatformKind::Windows => self
                .resolve(PathPlaceholder::LocalAppData)
                .unwrap_or_else(|| self.home_directory().join("AppData").join("Local"))
                .join("AICleaner"),
            PlatformKind::Linux => self
                .resolve(PathPlaceholder::XdgData)
                .unwrap_or_else(|| self.home_directory().join(".local").join("share"))
                .join("aicleaner"),
        }
    }

    fn temporary_roots(&self) -> TemporaryRoots {
        #[cfg(unix)]
        {
            posix::temporary_roots()
        }
        #[cfg(windows)]
        {
            windows::temporary_roots()
        }
    }

    fn identity(&self, path: &Path) -> Result<FileIdentity, PlatformFileError> {
        #[cfg(unix)]
        {
            posix::file_identity(path)
        }
        #[cfg(windows)]
        {
            windows::file_identity(path)
        }
    }

    fn disk_capacity(&self, path: &Path) -> Option<DiskCapacity> {
        #[cfg(unix)]
        {
            posix::disk_capacity(path)
        }
        #[cfg(windows)]
        {
            windows::disk_capacity(path)
        }
    }

    fn move_to_trash(&self, path: &Path) -> Result<TrashOutcome, TrashError> {
        #[cfg(unix)]
        {
            posix::move_to_trash(self, path)
        }
        #[cfg(windows)]
        {
            windows::move_to_trash(self, path)
        }
    }

    fn startup_volume_path(&self) -> PathBuf {
        #[cfg(target_os = "macos")]
        {
            PathBuf::from("/System/Volumes/Data")
        }
        #[cfg(target_os = "windows")]
        {
            let drive = self
                .environment_variable("SystemDrive")
                .unwrap_or_else(|| "C:".to_string());
            PathBuf::from(format!("{drive}\\"))
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            PathBuf::from("/")
        }
    }

    fn protected_user_directories(&self) -> Vec<PathBuf> {
        #[cfg(windows)]
        {
            windows::protected_user_directories()
        }
        #[cfg(not(windows))]
        {
            Vec::new()
        }
    }

    fn current_executable_path(&self) -> Option<PathBuf> {
        std::env::current_exe().ok()
    }

    fn environment_variable(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }

    fn has_active_file_lock(&self, path: &Path) -> bool {
        #[cfg(unix)]
        {
            posix::has_active_file_lock(path)
        }
        #[cfg(windows)]
        {
            windows::has_active_file_lock(path)
        }
    }

    fn resolve_symlinks(&self, path: &Path) -> PathBuf {
        #[cfg(unix)]
        {
            let resolved = posix::resolve_real_path(path)
                .unwrap_or_else(|| PlatformPath::resolve_symlinks_fallback(path));
            #[cfg(target_os = "macos")]
            {
                PlatformPath::standardize_macos_path(resolved)
            }
            #[cfg(not(target_os = "macos"))]
            {
                resolved
            }
        }
        #[cfg(windows)]
        {
            windows::resolve_real_path(path)
                .unwrap_or_else(|| PlatformPath::resolve_symlinks_fallback(path))
        }
    }

    fn read_link(&self, path: &Path) -> Option<String> {
        #[cfg(unix)]
        {
            posix::read_link(path)
        }
        #[cfg(windows)]
        {
            windows::read_link(path)
        }
    }

    fn volume_is_case_sensitive(&self, path: &Path) -> bool {
        #[cfg(unix)]
        {
            posix::volume_is_case_sensitive(path)
                .unwrap_or_else(|| !self.paths_are_case_insensitive())
        }
        #[cfg(windows)]
        {
            let _ = path;
            false
        }
    }

    fn contents_of_directory(&self, path: &Path) -> Result<Vec<PathBuf>, PlatformFileError> {
        #[cfg(unix)]
        {
            posix::list_directory(path)
        }
        #[cfg(windows)]
        {
            windows::list_directory(path)
        }
    }

    fn open_read_only_regular_file(&self, path: &Path) -> Option<Box<dyn ReadOnlyFileReader>> {
        #[cfg(unix)]
        {
            posix::open_read_only_regular_file(path)
        }
        #[cfg(windows)]
        {
            windows::open_read_only_regular_file(path)
        }
    }
}

pub type IdentityOverrideFn =
    Arc<dyn Fn(&Path) -> Result<Option<FileIdentity>, PlatformFileError> + Send + Sync>;
pub type OwnerOverrideFn = Arc<dyn Fn(&Path) -> Option<Principal> + Send + Sync>;
pub type DiskCapacityOverrideFn = Arc<dyn Fn(&Path) -> Option<DiskCapacity> + Send + Sync>;
pub type ActiveLockOverrideFn = Arc<dyn Fn(&Path) -> bool + Send + Sync>;
pub type MoveToTrashOverrideFn =
    Arc<dyn Fn(&Path) -> Result<TrashOutcome, TrashError> + Send + Sync>;

/// Deterministic test/sandbox wrapper around any `PlatformAdapter`.
pub struct SandboxPlatformAdapter {
    pub base: Arc<dyn PlatformAdapter>,
    pub platform: PlatformKind,
    pub home_directory: PathBuf,
    pub current_principal: Principal,
    pub self_identifiers: Vec<String>,
    pub paths_are_case_insensitive: bool,
    pub custom_user_data_directory: Option<PathBuf>,
    pub custom_temporary_roots: Option<TemporaryRoots>,
    pub custom_startup_volume_path: Option<PathBuf>,
    pub protected_user_directories: Vec<PathBuf>,
    pub environment_overrides: HashMap<String, String>,
    pub identity_override: Option<IdentityOverrideFn>,
    pub owner_override: Option<OwnerOverrideFn>,
    pub disk_capacity_override: Option<DiskCapacityOverrideFn>,
    pub active_lock_override: Option<ActiveLockOverrideFn>,
    pub move_to_trash_override: Option<MoveToTrashOverrideFn>,
    pub mock_trash_directory: Option<PathBuf>,
}

impl SandboxPlatformAdapter {
    pub fn new(home_directory: PathBuf) -> Self {
        let base: Arc<dyn PlatformAdapter> = Arc::new(HostPlatformAdapter::new());
        let platform = base.platform();
        let current_principal = base.current_principal();
        let self_identifiers = base.self_identifiers();
        Self {
            base,
            platform,
            home_directory,
            current_principal,
            self_identifiers,
            paths_are_case_insensitive: platform != PlatformKind::Linux,
            custom_user_data_directory: None,
            custom_temporary_roots: None,
            custom_startup_volume_path: None,
            protected_user_directories: Vec::new(),
            environment_overrides: HashMap::new(),
            identity_override: None,
            owner_override: None,
            disk_capacity_override: None,
            active_lock_override: None,
            move_to_trash_override: None,
            mock_trash_directory: None,
        }
    }

    pub fn with_platform(mut self, platform: PlatformKind) -> Self {
        self.platform = platform;
        self.paths_are_case_insensitive = platform != PlatformKind::Linux;
        self
    }

    fn xdg_path(&self, variable: &str, fallback: &str) -> PathBuf {
        if let Some(val) = self.environment_overrides.get(variable) {
            if PlatformPath::is_absolute(val) {
                return PathBuf::from(val);
            }
        }
        self.home_directory.join(fallback)
    }
}

impl PlatformAdapter for SandboxPlatformAdapter {
    fn platform(&self) -> PlatformKind {
        self.platform
    }

    fn home_directory(&self) -> PathBuf {
        self.home_directory.clone()
    }

    fn current_principal(&self) -> Principal {
        self.current_principal.clone()
    }

    fn self_identifiers(&self) -> Vec<String> {
        self.self_identifiers.clone()
    }

    fn paths_are_case_insensitive(&self) -> bool {
        self.paths_are_case_insensitive
    }

    fn resolve(&self, placeholder: PathPlaceholder) -> Option<PathBuf> {
        match (self.platform, placeholder) {
            (_, PathPlaceholder::Home) => Some(self.home_directory.clone()),
            (_, PathPlaceholder::Tmp) => Some(self.temporary_roots().user),
            (PlatformKind::Macos, PathPlaceholder::AppSupport) => {
                Some(self.home_directory.join("Library/Application Support"))
            }
            (PlatformKind::Macos, PathPlaceholder::Caches) => {
                Some(self.home_directory.join("Library/Caches"))
            }
            (PlatformKind::Macos, PathPlaceholder::Logs) => {
                Some(self.home_directory.join("Library/Logs"))
            }
            (PlatformKind::Macos, PathPlaceholder::Applications) => {
                Some(self.home_directory.join("SystemApplications"))
            }
            (PlatformKind::Windows, PathPlaceholder::AppData) => {
                Some(self.home_directory.join("AppData/Roaming"))
            }
            (PlatformKind::Windows, PathPlaceholder::LocalAppData) => {
                Some(self.home_directory.join("AppData/Local"))
            }
            (PlatformKind::Linux, PathPlaceholder::XdgConfig) => {
                Some(self.xdg_path("XDG_CONFIG_HOME", ".config"))
            }
            (PlatformKind::Linux, PathPlaceholder::XdgCache) => {
                Some(self.xdg_path("XDG_CACHE_HOME", ".cache"))
            }
            (PlatformKind::Linux, PathPlaceholder::XdgData) => {
                Some(self.xdg_path("XDG_DATA_HOME", ".local/share"))
            }
            _ => None,
        }
    }

    fn user_data_directory(&self) -> PathBuf {
        if let Some(custom) = &self.custom_user_data_directory {
            return custom.clone();
        }
        match self.platform {
            PlatformKind::Macos => self
                .home_directory
                .join("Library/Application Support/AICleaner"),
            PlatformKind::Windows => self.home_directory.join("AppData/Local/AICleaner"),
            PlatformKind::Linux => self.home_directory.join(".local/share/aicleaner"),
        }
    }

    fn temporary_roots(&self) -> TemporaryRoots {
        if let Some(custom) = &self.custom_temporary_roots {
            return custom.clone();
        }
        self.base.temporary_roots()
    }

    fn startup_volume_path(&self) -> PathBuf {
        self.custom_startup_volume_path
            .clone()
            .unwrap_or_else(|| self.base.startup_volume_path())
    }

    fn protected_user_directories(&self) -> Vec<PathBuf> {
        self.protected_user_directories.clone()
    }

    fn current_executable_path(&self) -> Option<PathBuf> {
        self.base.current_executable_path()
    }

    fn environment_variable(&self, name: &str) -> Option<String> {
        if let Some(val) = self.environment_overrides.get(name) {
            return Some(val.clone());
        }
        self.base.environment_variable(name)
    }

    fn identity(&self, path: &Path) -> Result<FileIdentity, PlatformFileError> {
        if let Some(ref f) = self.identity_override {
            if let Some(custom) = f(path)? {
                return Ok(custom);
            }
        }
        let mut id = self.base.identity(path)?;
        if let Some(ref owner_fn) = self.owner_override {
            if let Some(custom_owner) = owner_fn(path) {
                id.owner = Some(custom_owner);
            }
        }
        Ok(id)
    }

    fn disk_capacity(&self, path: &Path) -> Option<DiskCapacity> {
        if let Some(ref f) = self.disk_capacity_override {
            return f(path);
        }
        self.base.disk_capacity(path)
    }

    fn has_active_file_lock(&self, path: &Path) -> bool {
        if let Some(ref f) = self.active_lock_override {
            return f(path);
        }
        self.base.has_active_file_lock(path)
    }

    fn resolve_symlinks(&self, path: &Path) -> PathBuf {
        self.base.resolve_symlinks(path)
    }

    fn read_link(&self, path: &Path) -> Option<String> {
        self.base.read_link(path)
    }

    fn volume_is_case_sensitive(&self, path: &Path) -> bool {
        if self.platform != self.base.platform() {
            return !self.paths_are_case_insensitive;
        }
        self.base.volume_is_case_sensitive(path)
    }

    fn contents_of_directory(&self, path: &Path) -> Result<Vec<PathBuf>, PlatformFileError> {
        self.base.contents_of_directory(path)
    }

    fn open_read_only_regular_file(&self, path: &Path) -> Option<Box<dyn ReadOnlyFileReader>> {
        self.base.open_read_only_regular_file(path)
    }

    fn move_to_trash(&self, path: &Path) -> Result<TrashOutcome, TrashError> {
        if let Some(ref f) = self.move_to_trash_override {
            return f(path);
        }
        if let Some(ref mock_dir) = self.mock_trash_directory {
            std::fs::create_dir_all(mock_dir).map_err(|e| TrashError::Failed(e.to_string()))?;
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("item");
            let mut dest = mock_dir.join(name);
            let mut suffix = 1usize;
            while dest.exists() {
                dest = mock_dir.join(format!("{name}-{suffix}"));
                suffix += 1;
            }
            std::fs::rename(path, &dest).map_err(|e| TrashError::Failed(e.to_string()))?;
            return Ok(TrashOutcome::Trashed {
                location: Some(dest),
            });
        }
        self.base.move_to_trash(path)
    }
}
