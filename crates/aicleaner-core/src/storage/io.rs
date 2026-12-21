use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::platform::{FileTimestamp, PlatformPath};
use crate::utilities::{format_compact_utc, generate_uuid_v4};

#[derive(Debug)]
pub enum CoreStorageError {
    CorruptFile {
        path: String,
        backup_path: Option<String>,
    },
    Io(std::io::Error),
    Serialize(serde_json::Error),
}

impl fmt::Display for CoreStorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CorruptFile { path, backup_path } => {
                if let Some(backup) = backup_path {
                    write!(f, "数据文件无法解析：{path}。原文件已备份至 {backup}")
                } else {
                    write!(f, "数据文件无法解析：{path}。原文件保留在原位置，请先修复。")
                }
            }
            Self::Io(err) => write!(f, "{err}"),
            Self::Serialize(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for CoreStorageError {}

impl From<std::io::Error> for CoreStorageError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

/// 用户数据存储损坏保护与原子 JSON 读写（ADR 0001 第 7.3 节，1:1 port of Swift `CoreStorageIO`）。
pub struct CoreStorageIO;

impl CoreStorageIO {
    pub fn read_json<T: DeserializeOwned>(
        path: &Path,
        quarantine_on_corruption: bool,
    ) -> Result<Option<T>, CoreStorageError> {
        match fs::symlink_metadata(path) {
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(CoreStorageError::Io(err)),
        }
        let data = fs::read(path)?;
        match serde_json::from_slice::<T>(&data) {
            Ok(val) => Ok(Some(val)),
            Err(_) => {
                let backup = if quarantine_on_corruption {
                    Self::quarantine_corrupt_file(path, FileTimestamp::now())
                        .map(|p| PlatformPath::file_system_path(&p))
                } else {
                    None
                };
                Err(CoreStorageError::CorruptFile {
                    path: PlatformPath::file_system_path(path),
                    backup_path: backup,
                })
            }
        }
    }

    pub fn write_json<T: Serialize>(value: &T, path: &Path) -> Result<(), CoreStorageError> {
        let data = serde_json::to_vec_pretty(value).map_err(CoreStorageError::Serialize)?;
        Self::write_bytes_atomic(&data, path)
    }

    pub fn write_json_compact<T: Serialize>(value: &T, path: &Path) -> Result<(), CoreStorageError> {
        let data = serde_json::to_vec(value).map_err(CoreStorageError::Serialize)?;
        Self::write_bytes_atomic(&data, path)
    }

    pub fn write_bytes_atomic(bytes: &[u8], path: &Path) -> Result<(), CoreStorageError> {
        static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        fs::create_dir_all(parent)?;

        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("data.json");
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let tmp_path = parent.join(format!(".{file_name}.tmp-{pid}-{seq}"));

        if let Err(err) = fs::write(&tmp_path, bytes) {
            let _ = fs::remove_file(&tmp_path);
            return Err(CoreStorageError::Io(err));
        }

        if let Err(err) = Self::rename_atomic(&tmp_path, path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(CoreStorageError::Io(err));
        }
        Ok(())
    }

    fn rename_atomic(from: &Path, to: &Path) -> std::io::Result<()> {
        #[cfg(windows)]
        {
            let mut last_err = None;
            for attempt in 0..5u32 {
                match fs::rename(from, to) {
                    Ok(()) => return Ok(()),
                    Err(err) => {
                        let transient = err.kind() == std::io::ErrorKind::PermissionDenied
                            || matches!(err.raw_os_error(), Some(5 | 32 | 33));
                        if !transient || attempt == 4 {
                            return Err(err);
                        }
                        last_err = Some(err);
                        std::thread::sleep(std::time::Duration::from_millis(10u64 << attempt));
                    }
                }
            }
            Err(last_err.unwrap_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::Other, "atomic rename failed")
            }))
        }
        #[cfg(not(windows))]
        {
            fs::rename(from, to)
        }
    }

    pub fn quarantine_corrupt_file(storage_path: &Path, now: FileTimestamp) -> Option<PathBuf> {
        if !storage_path.exists() {
            return None;
        }
        let parent = storage_path.parent()?;
        let file_name = PlatformPath::last_path_component(&PlatformPath::normalize_path(storage_path));
        let stem = PlatformPath::deleting_path_extension(&file_name);
        let ext = PlatformPath::path_extension(&file_name);
        let stamp = format_compact_utc(now);
        let suffix = if ext.is_empty() {
            String::new()
        } else {
            format!(".{ext}")
        };

        let mut candidate = parent.join(format!("{stem}.corrupt-{stamp}{suffix}"));
        if candidate.exists() {
            let short_uuid = &generate_uuid_v4()[..8];
            candidate = parent.join(format!("{stem}.corrupt-{stamp}-{short_uuid}{suffix}"));
        }

        match fs::rename(storage_path, &candidate) {
            Ok(()) => Some(candidate),
            Err(_) => None,
        }
    }
}
