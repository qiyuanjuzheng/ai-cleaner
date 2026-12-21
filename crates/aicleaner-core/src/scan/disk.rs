use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::platform::{HostPlatformAdapter, PlatformAdapter};

/// 磁盘容量快照（1:1 port of Swift `DiskUsageSnapshot`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DiskUsageSnapshot {
    pub total_bytes: i64,
    pub available_bytes: i64,
}

impl DiskUsageSnapshot {
    pub fn new(total_bytes: i64, available_bytes: i64) -> Option<Self> {
        if total_bytes <= 0 || available_bytes < 0 || available_bytes > total_bytes {
            return None;
        }
        Some(Self {
            total_bytes,
            available_bytes,
        })
    }

    pub const fn used_bytes(self) -> i64 {
        self.total_bytes - self.available_bytes
    }

    pub fn used_fraction(self) -> f64 {
        self.used_bytes() as f64 / self.total_bytes as f64
    }
}

/// 启动卷容量读取器（1:1 port of Swift `StartupDiskCapacityReader`）
pub struct StartupDiskCapacityReader {
    volume_path: PathBuf,
    query: Box<dyn Fn(&Path) -> Option<(i64, i64)> + Send + Sync>,
}

impl StartupDiskCapacityReader {
    pub fn default_host() -> Self {
        Self::for_platform(Arc::new(HostPlatformAdapter::new()))
    }

    pub fn for_platform(platform: Arc<dyn PlatformAdapter>) -> Self {
        let volume_path = platform.startup_volume_path();
        Self {
            volume_path,
            query: Box::new(move |path| {
                let cap = platform.disk_capacity(path)?;
                Some((cap.total, cap.available))
            }),
        }
    }

    pub fn custom<F>(volume_path: PathBuf, query: F) -> Self
    where
        F: Fn(&Path) -> Option<(i64, i64)> + Send + Sync + 'static,
    {
        Self {
            volume_path,
            query: Box::new(query),
        }
    }

    pub fn read(&self) -> Option<DiskUsageSnapshot> {
        let (total, available) = (self.query)(&self.volume_path)?;
        DiskUsageSnapshot::new(total, available)
    }
}
