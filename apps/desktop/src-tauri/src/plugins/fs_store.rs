use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::HostError;

use super::models::{PluginStateFile, PluginStateRecord};
use super::{PluginManager, ALLOWED_PACK_FILES, MAX_STATE_BYTES};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);
static PLUGIN_MUTATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(super) fn lock_plugin_mutations() -> std::sync::MutexGuard<'static, ()> {
    PLUGIN_MUTATION_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(super) fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// Resolves the plugins root directory matching `aicleaner-core` (`HostPlatformAdapter`).
///
/// When `AI_CLEANER_HOME` is set, `aicleaner_rpc::stdio::build_platform_adapter_with_env`
/// overrides `user_data_directory()` to `<AI_CLEANER_HOME>/.aicleaner-data` across all platforms,
/// so we resolve `<AI_CLEANER_HOME>/.aicleaner-data/plugins` to share the exact directory.
pub fn plugins_root_for_host() -> Result<PathBuf, HostError> {
    #[cfg(target_os = "windows")]
    {
        if std::env::var("AI_CLEANER_HOME")
            .ok()
            .is_none_or(|v| v.trim().is_empty())
        {
            use aicleaner_core::platform::{HostPlatformAdapter, PlatformAdapter};
            return Ok(HostPlatformAdapter::new().user_data_directory().join("plugins"));
        }
    }
    plugins_root_from_env(|key| std::env::var(key).ok())
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut last_err = None;
        for attempt in 0..5u32 {
            match fs::rename(from, to) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    let transient = err.kind() == ErrorKind::PermissionDenied
                        || matches!(err.raw_os_error(), Some(5 | 32 | 33));
                    if !transient || attempt == 4 {
                        return Err(err);
                    }
                    last_err = Some(err);
                    std::thread::sleep(Duration::from_millis(10u64 << attempt));
                }
            }
        }
        Err(last_err.unwrap_or_else(|| {
            std::io::Error::new(ErrorKind::Other, "atomic rename failed")
        }))
    }
    #[cfg(not(windows))]
    {
        fs::rename(from, to)
    }
}

pub(super) fn plugins_root_from_env<F>(get_env: F) -> Result<PathBuf, HostError>
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(raw_home) = get_env("AI_CLEANER_HOME") {
        let trimmed = raw_home.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed).join(".aicleaner-data").join("plugins"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        let home = get_env("HOME")
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                HostError::new("host.plugins.dataDirUnavailable", "无法确定插件存储目录")
            })?;
        Ok(PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("AICleaner")
            .join("plugins"))
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(local_app_data) = get_env("LOCALAPPDATA").filter(|v| !v.trim().is_empty()) {
            return Ok(PathBuf::from(local_app_data)
                .join("AICleaner")
                .join("plugins"));
        }
        let home = get_env("USERPROFILE")
            .or_else(|| get_env("HOME"))
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                HostError::new("host.plugins.dataDirUnavailable", "无法确定插件存储目录")
            })?;
        Ok(PathBuf::from(home)
            .join("AppData")
            .join("Local")
            .join("AICleaner")
            .join("plugins"))
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        if let Some(xdg_data) = get_env("XDG_DATA_HOME").filter(|v| v.starts_with('/')) {
            return Ok(PathBuf::from(xdg_data).join("aicleaner").join("plugins"));
        }
        let home = get_env("HOME")
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                HostError::new("host.plugins.dataDirUnavailable", "无法确定插件存储目录")
            })?;
        Ok(PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("aicleaner")
            .join("plugins"))
    }
}

pub(super) fn format_unix_secs_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant's civil_from_days algorithm (accurate for all Gregorian dates).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

pub(super) fn now_rfc3339_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_secs_rfc3339(secs)
}

pub(super) fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{nanos}-{seq}", std::process::id())
}

pub(super) fn read_bounded_regular_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, HostError> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == ErrorKind::NotFound {
            HostError::with_params(
                "host.plugins.sourceNotFound",
                json!({ "path": path.to_string_lossy() }),
                format!("文件不存在：{}", path.display()),
            )
        } else {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法读取文件元数据：{e}"),
            )
        }
    })?;
    if is_symlink_or_reparse(&meta) {
        return Err(HostError::with_params(
            "host.plugins.symlinkRejected",
            json!({ "path": path.to_string_lossy() }),
            format!("不允许读取符号链接：{}", path.display()),
        ));
    }
    if !meta.is_file() {
        return Err(HostError::with_params(
            "host.plugins.invalidSourcePath",
            json!({ "path": path.to_string_lossy() }),
            format!("目标不是常规文件：{}", path.display()),
        ));
    }
    if meta.len() > max_bytes as u64 {
        return Err(HostError::with_params(
            "host.plugins.fileTooLarge",
            json!({ "file": path.file_name().and_then(OsStr::to_str).unwrap_or(""), "maxBytes": max_bytes }),
            format!("文件大小超出上限（最大 {max_bytes} 字节）"),
        ));
    }

    let file = File::open(path).map_err(|e| {
        HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("无法打开文件：{e}"),
        )
    })?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    file.take((max_bytes as u64) + 1)
        .read_to_end(&mut buf)
        .map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("读取文件失败：{e}"),
            )
        })?;
    if buf.len() > max_bytes {
        return Err(HostError::with_params(
            "host.plugins.fileTooLarge",
            json!({ "file": path.file_name().and_then(OsStr::to_str).unwrap_or(""), "maxBytes": max_bytes }),
            format!("文件大小超出上限（最大 {max_bytes} 字节）"),
        ));
    }
    Ok(buf)
}

pub(super) fn write_file_atomic(dest: &Path, data: &[u8]) -> Result<(), HostError> {
    let parent = dest.parent().ok_or_else(|| {
        HostError::new("host.plugins.ioError", "目标文件路径缺少父目录")
    })?;
    fs::create_dir_all(parent).map_err(|e| {
        HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("无法创建目录：{e}"),
        )
    })?;

    if let Ok(meta) = fs::symlink_metadata(dest) {
        if is_symlink_or_reparse(&meta) {
            return Err(HostError::with_params(
                "host.plugins.symlinkRejected",
                json!({ "path": dest.to_string_lossy() }),
                "目标文件为符号链接，已拒绝写入",
            ));
        }
    }

    let file_name = dest
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("file");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", unique_suffix()));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("写入临时文件失败：{e}"),
        ));
    }

    if let Err(e) = rename_with_retry(&tmp_path, dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(HostError::with_params(
            "host.plugins.ioError",
            json!({ "detail": e.to_string() }),
            format!("原子替换文件失败：{e}"),
        ));
    }

    Ok(())
}

pub(super) struct StagingDir {
    path: PathBuf,
    armed: bool,
}

impl StagingDir {
    pub(super) fn create(plugins_root: &Path, plugin_id: &str) -> Result<Self, HostError> {
        let staging_root = plugins_root.join(".staging");
        fs::create_dir_all(&staging_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件暂存目录：{e}"),
            )
        })?;
        let path = staging_root.join(format!("{plugin_id}-{}", unique_suffix()));
        fs::create_dir_all(&path).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件暂存目录：{e}"),
            )
        })?;
        Ok(Self { path, armed: true })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn write_whitelisted(&self, rel_path: &str, bytes: &[u8]) -> Result<(), HostError> {
        if !ALLOWED_PACK_FILES.contains(&rel_path) {
            return Err(HostError::with_params(
                "host.plugins.disallowedFile",
                json!({ "file": rel_path }),
                format!("不允许的插件文件：{rel_path}"),
            ));
        }
        let mut dest = self.path.clone();
        for segment in rel_path.split('/') {
            dest.push(segment);
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法创建暂存子目录：{e}"),
                )
            })?;
        }
        fs::write(&dest, bytes).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("写入暂存文件失败：{e}"),
            )
        })
    }

    pub(super) fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StagingDir {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

pub(super) fn remove_path_safely(path: &Path) -> Result<(), HostError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(HostError::with_params(
                "host.plugins.removeFailed",
                json!({ "detail": e.to_string() }),
                format!("无法检查待删除插件目录：{e}"),
            ));
        }
    };

    let result = if is_symlink_or_reparse(&meta) {
        fs::remove_file(path).or_else(|_| fs::remove_dir(path))
    } else if meta.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };

    result.map_err(|e| {
        HostError::with_params(
            "host.plugins.removeFailed",
            json!({ "detail": e.to_string() }),
            format!("删除插件目录失败：{e}"),
        )
    })
}

impl PluginManager {
    pub(super) fn installed_root(&self) -> PathBuf {
        self.plugins_root.join("installed")
    }

    pub(super) fn state_file_path(&self) -> PathBuf {
        self.plugins_root.join("plugins-state.json")
    }

    pub(super) fn state_lock_path(&self) -> PathBuf {
        self.plugins_root.join("plugins-state.lock")
    }

    /// Acquires the cross-process advisory file lock (`plugins-state.lock`) shared with
    /// Swift Core's `ClientPackStore` to prevent lost-update races on `plugins-state.json`.
    pub(super) fn lock_state_file(&self) -> Result<fs::File, HostError> {
        fs::create_dir_all(&self.plugins_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件目录：{e}"),
            )
        })?;
        let lock_path = self.state_lock_path();
        if let Ok(meta) = fs::symlink_metadata(&lock_path) {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(HostError::with_params(
                    "host.plugins.symlinkRejected",
                    json!({ "path": lock_path.to_string_lossy() }),
                    "插件状态锁文件异常，已拒绝访问",
                ));
            }
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|e| {
                HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法打开插件状态锁文件：{e}"),
                )
            })?;
        for attempt in 0..200 {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(fs::TryLockError::WouldBlock) if attempt < 199 => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => {
                    return Err(HostError::with_params(
                        "host.plugins.ioError",
                        json!({ "detail": e.to_string() }),
                        format!("无法获取插件状态文件锁：{e}"),
                    ));
                }
            }
        }
        Err(HostError::new(
            "host.plugins.ioError",
            "等待插件状态文件锁超时",
        ))
    }

    pub(super) fn registry_cache_path(&self) -> PathBuf {
        self.plugins_root.join("registry-cache.json")
    }

    pub(super) fn icon_cache_dir(&self) -> PathBuf {
        self.plugins_root.join("icon-cache")
    }

    pub(super) fn load_state_lenient(&self) -> Result<PluginStateFile, HostError> {
        let path = self.state_file_path();
        let bytes = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(PluginStateFile::default()),
            Err(e) => {
                return Err(HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法读取插件状态文件元数据：{e}"),
                ));
            }
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(HostError::with_params(
                        "host.plugins.symlinkRejected",
                        json!({ "path": path.to_string_lossy() }),
                        "插件状态文件为符号链接，已拒绝访问",
                    ));
                }
                read_bounded_regular_file(&path, MAX_STATE_BYTES)?
            }
        };

        let Ok(Value::Object(root)) = serde_json::from_slice::<Value>(&bytes) else {
            return Ok(PluginStateFile::default());
        };

        let schema_version = root
            .get("schemaVersion")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(1);

        let mut plugins = BTreeMap::new();
        if let Some(Value::Object(entries)) = root.get("plugins") {
            for (key, value) in entries {
                if !value.is_object() {
                    continue;
                }
                if let Ok(record) = serde_json::from_value::<PluginStateRecord>(value.clone()) {
                    plugins.insert(key.clone(), record);
                }
            }
        }

        Ok(PluginStateFile {
            schema_version,
            plugins,
        })
    }

    pub(super) fn save_state_atomic(&self, state: &PluginStateFile) -> Result<(), HostError> {
        let mut json_bytes = serde_json::to_vec_pretty(state).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("序列化插件状态失败：{e}"),
            )
        })?;
        json_bytes.push(b'\n');
        write_file_atomic(&self.state_file_path(), &json_bytes)
    }

    pub(super) fn replace_installed_dir_atomic(
        &self,
        plugin_id: &str,
        staging: &mut StagingDir,
    ) -> Result<(), HostError> {
        let installed_root = self.installed_root();
        fs::create_dir_all(&installed_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法创建插件安装目录：{e}"),
            )
        })?;
        let installed_meta = fs::symlink_metadata(&installed_root).map_err(|e| {
            HostError::with_params(
                "host.plugins.ioError",
                json!({ "detail": e.to_string() }),
                format!("无法检查插件安装目录：{e}"),
            )
        })?;
        if is_symlink_or_reparse(&installed_meta) || !installed_meta.is_dir() {
            return Err(HostError::with_params(
                "host.plugins.symlinkRejected",
                json!({ "path": installed_root.to_string_lossy() }),
                "插件安装目录异常（不允许符号链接）",
            ));
        }

        let target_dir = installed_root.join(plugin_id);
        let backup_dir = self
            .plugins_root
            .join(".staging")
            .join(format!("{plugin_id}-backup-{}", unique_suffix()));

        let moved_old = match fs::symlink_metadata(&target_dir) {
            Ok(_) => {
                rename_with_retry(&target_dir, &backup_dir).map_err(|e| {
                    HostError::with_params(
                        "host.plugins.installFailed",
                        json!({ "detail": e.to_string() }),
                        format!("无法备份旧版本插件目录：{e}"),
                    )
                })?;
                true
            }
            Err(e) if e.kind() == ErrorKind::NotFound => false,
            Err(e) => {
                return Err(HostError::with_params(
                    "host.plugins.installFailed",
                    json!({ "detail": e.to_string() }),
                    format!("无法检查插件目标目录：{e}"),
                ));
            }
        };

        if let Err(e) = rename_with_retry(staging.path(), &target_dir) {
            if moved_old {
                let _ = rename_with_retry(&backup_dir, &target_dir);
            }
            return Err(HostError::with_params(
                "host.plugins.installFailed",
                json!({ "detail": e.to_string() }),
                format!("无法原子替换插件目录：{e}"),
            ));
        }

        staging.disarm();
        if moved_old {
            let _ = remove_path_safely(&backup_dir);
        }
        Ok(())
    }
}
