use std::path::{Path, PathBuf};

use crate::models::LocalizedMessage;
use crate::platform::{FileIdentity, FileKind, FileTimestamp, PlatformAdapter, PlatformPath};
use crate::safety::guard::SafetyGuard;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotChangeDetail {
    pub reason: String,
    pub localized: LocalizedMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SnapshotIdentity {
    volume_id: u64,
    file_id: u64,
    file_id_high: u64,
    /// 有 birthtime 时优先比对创建时间戳；Linux 等读不到 birthtime 的平台回退比对 ctime（ADR 0001 第 5.2 节）。
    creation_anchor: Option<FileTimestamp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SnapshotEntry {
    identity: SnapshotIdentity,
    kind: FileKind,
    size: i64,
    changed: Option<FileTimestamp>,
    modified: FileTimestamp,
}

impl SnapshotEntry {
    fn from_identity(info: &FileIdentity) -> Option<Self> {
        if info.file_id == 0 && info.file_id_high == 0 {
            return None;
        }
        let anchor = info.created_timestamp.or(info.changed_timestamp);
        Some(Self {
            identity: SnapshotIdentity {
                volume_id: info.volume_id,
                file_id: info.file_id,
                file_id_high: info.file_id_high,
                creation_anchor: anchor,
            },
            kind: info.kind,
            size: info.size,
            changed: info.changed_timestamp,
            modified: info.modified_timestamp,
        })
    }

    fn at(path: &Path, platform: &dyn PlatformAdapter) -> Option<Self> {
        let info = platform.identity(path).ok()?;
        Self::from_identity(&info)
    }

    const fn is_directory(&self) -> bool {
        matches!(self.kind, FileKind::Directory)
    }

    const fn is_regular_file(&self) -> bool {
        matches!(self.kind, FileKind::Regular)
    }
}

/// 顺序无关的 192 位结构指纹（`O(1)` 常量内存），与 Swift `DescendantDigest` 逐位一致。
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
struct DescendantDigest {
    count: usize,
    sum_a: u64,
    sum_b: u64,
    xor_c: u64,
}

impl DescendantDigest {
    fn mix(&mut self, relative_path: &str, entry: &SnapshotEntry) {
        let mut h_a: u64 = 0xcbf2_9ce4_8422_2325;
        let mut h_b: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut h_c: u64 = 0x517c_c1b7_2722_0a95;

        #[inline(always)]
        fn feed(h_a: &mut u64, h_b: &mut u64, h_c: &mut u64, value: u64) {
            *h_a = DescendantDigest::split_mix_64(*h_a ^ value);
            *h_b = DescendantDigest::split_mix_64(
                h_b.wrapping_add(value).wrapping_mul(0xbf58_476d_1ce4_e5b9),
            );
            *h_c = DescendantDigest::split_mix_64(
                (*h_c ^ value.rotate_left(13)).wrapping_add(0x94d0_49bb_1331_11eb),
            );
        }

        // 按相对路径的精确 UTF-8 字节编码，捕获重命名、移动及大小写变化
        for &byte in relative_path.as_bytes() {
            let b = u64::from(byte);
            h_a = (h_a ^ b).wrapping_mul(0x1000_0000_1b3);
            h_b = h_b
                .wrapping_add(b)
                .wrapping_add(1)
                .wrapping_mul(0x9e37_79b1_85eb_ca87);
            h_c = (h_c.wrapping_shl(5).wrapping_add(h_c)) ^ b;
        }
        feed(&mut h_a, &mut h_b, &mut h_c, relative_path.len() as u64);

        feed(&mut h_a, &mut h_b, &mut h_c, entry.identity.volume_id);
        feed(&mut h_a, &mut h_b, &mut h_c, entry.identity.file_id);
        feed(&mut h_a, &mut h_b, &mut h_c, entry.identity.file_id_high);
        Self::feed_timestamp(&mut h_a, &mut h_b, &mut h_c, entry.identity.creation_anchor);
        Self::feed_kind(&mut h_a, &mut h_b, &mut h_c, entry.kind);
        feed(&mut h_a, &mut h_b, &mut h_c, entry.size as u64);
        Self::feed_timestamp(&mut h_a, &mut h_b, &mut h_c, entry.changed);
        Self::feed_timestamp(&mut h_a, &mut h_b, &mut h_c, Some(entry.modified));

        self.count = self.count.wrapping_add(1);
        self.sum_a = self.sum_a.wrapping_add(h_a);
        self.sum_b = self.sum_b.wrapping_add(h_b);
        self.xor_c ^= h_c;
    }

    #[inline(always)]
    fn feed_timestamp(h_a: &mut u64, h_b: &mut u64, h_c: &mut u64, ts: Option<FileTimestamp>) {
        #[inline(always)]
        fn feed(h_a: &mut u64, h_b: &mut u64, h_c: &mut u64, value: u64) {
            *h_a = DescendantDigest::split_mix_64(*h_a ^ value);
            *h_b = DescendantDigest::split_mix_64(
                h_b.wrapping_add(value).wrapping_mul(0xbf58_476d_1ce4_e5b9),
            );
            *h_c = DescendantDigest::split_mix_64(
                (*h_c ^ value.rotate_left(13)).wrapping_add(0x94d0_49bb_1331_11eb),
            );
        }

        if let Some(ts) = ts {
            feed(h_a, h_b, h_c, 1);
            feed(h_a, h_b, h_c, ts.seconds as u64);
            feed(h_a, h_b, h_c, i64::from(ts.nanoseconds) as u64);
        } else {
            feed(h_a, h_b, h_c, 0);
        }
    }

    #[inline(always)]
    fn feed_kind(h_a: &mut u64, h_b: &mut u64, h_c: &mut u64, kind: FileKind) {
        #[inline(always)]
        fn feed(h_a: &mut u64, h_b: &mut u64, h_c: &mut u64, value: u64) {
            *h_a = DescendantDigest::split_mix_64(*h_a ^ value);
            *h_b = DescendantDigest::split_mix_64(
                h_b.wrapping_add(value).wrapping_mul(0xbf58_476d_1ce4_e5b9),
            );
            *h_c = DescendantDigest::split_mix_64(
                (*h_c ^ value.rotate_left(13)).wrapping_add(0x94d0_49bb_1331_11eb),
            );
        }

        match kind {
            FileKind::Regular => feed(h_a, h_b, h_c, 1),
            FileKind::Directory => feed(h_a, h_b, h_c, 2),
            FileKind::Symlink => feed(h_a, h_b, h_c, 3),
            FileKind::ReparsePoint { tag } => {
                feed(h_a, h_b, h_c, 4);
                feed(h_a, h_b, h_c, u64::from(tag));
            }
            FileKind::Fifo => feed(h_a, h_b, h_c, 5),
            FileKind::Socket => feed(h_a, h_b, h_c, 6),
            FileKind::Device => feed(h_a, h_b, h_c, 7),
            FileKind::Other => feed(h_a, h_b, h_c, 8),
        }
    }

    #[inline(always)]
    fn split_mix_64(x: u64) -> u64 {
        let mut z = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

/// 供 `DirectorySizer.inspect` 在单次目录遍历中同步构造快照，消除二次全树扫描。
#[derive(Debug, Clone)]
pub struct FileCleanupSnapshotBuilder {
    root: SnapshotEntry,
    latest: Option<FileTimestamp>,
    digest: DescendantDigest,
    failed: bool,
}

impl FileCleanupSnapshotBuilder {
    pub fn new(root_identity: &FileIdentity) -> Option<Self> {
        let root = SnapshotEntry::from_identity(root_identity)?;
        let latest = if root.is_regular_file() {
            Some(root.modified)
        } else {
            None
        };
        Some(Self {
            root,
            latest,
            digest: DescendantDigest::default(),
            failed: false,
        })
    }

    pub fn invalidate(&mut self) {
        self.failed = true;
    }

    pub fn record_descendant(&mut self, relative_path: &str, identity: &FileIdentity) {
        if self.failed {
            return;
        }
        let Some(entry) = SnapshotEntry::from_identity(identity) else {
            self.failed = true;
            return;
        };
        if entry.is_regular_file() {
            self.latest = Some(match self.latest {
                Some(prev) => prev.max(entry.modified),
                None => entry.modified,
            });
        }
        self.digest.mix(relative_path, &entry);
    }

    pub fn finish_non_directory(self) -> Option<FileCleanupSnapshot> {
        if self.failed || self.root.is_directory() {
            return None;
        }
        Some(FileCleanupSnapshot {
            root: self.root,
            digest: self.digest,
            modified_at: self.latest,
        })
    }

    pub fn finish_directory(
        self,
        raw_path: &Path,
        platform: &dyn PlatformAdapter,
    ) -> Option<FileCleanupSnapshot> {
        if self.failed || !self.root.is_directory() {
            return None;
        }
        let url = SafetyGuard::normalize_temp_path(raw_path, platform);
        if SnapshotEntry::at(&url, platform).as_ref() != Some(&self.root) {
            return None;
        }
        Some(FileCleanupSnapshot {
            root: self.root,
            digest: self.digest,
            modified_at: self.latest,
        })
    }
}

/// 通过 `PlatformAdapter` 捕获扫描条目及其目录后代的文件身份快照（绝不穿透符号链接或 Windows 重解析点）。
/// 1:1 port of Swift `FileCleanupSnapshot`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FileCleanupSnapshot {
    root: SnapshotEntry,
    digest: DescendantDigest,
    /// Directory-backed sessions use the latest modification time of their regular files.
    pub modified_at: Option<FileTimestamp>,
}

impl FileCleanupSnapshot {
    pub fn capture(raw_path: &Path, platform: &dyn PlatformAdapter) -> Option<Self> {
        Self::capture_cancellable(raw_path, platform, &|| false)
    }

    pub fn capture_cancellable(
        raw_path: &Path,
        platform: &dyn PlatformAdapter,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Option<Self> {
        let url = SafetyGuard::normalize_temp_path(raw_path, platform);
        if is_cancelled() {
            return None;
        }
        let root = SnapshotEntry::at(&url, platform)?;
        let mut latest = if root.is_regular_file() {
            Some(root.modified)
        } else {
            None
        };
        let mut digest = DescendantDigest::default();

        if root.is_directory() {
            let mut stack: Vec<(PathBuf, String)> = vec![(url.clone(), String::new())];
            while let Some((current_dir, prefix)) = stack.pop() {
                if is_cancelled() {
                    return None;
                }
                let children = platform.contents_of_directory(&current_dir).ok()?;
                for child in children {
                    if is_cancelled() {
                        return None;
                    }
                    let entry = SnapshotEntry::at(&child, platform)?;
                    let name =
                        PlatformPath::last_path_component(&PlatformPath::normalize_path(&child));
                    let relative_path = if prefix.is_empty() {
                        name
                    } else {
                        format!("{prefix}/{name}")
                    };
                    if entry.is_regular_file() {
                        latest = Some(match latest {
                            Some(prev) => prev.max(entry.modified),
                            None => entry.modified,
                        });
                    }
                    digest.mix(&relative_path, &entry);
                    if entry.is_directory() {
                        stack.push((child, relative_path));
                    }
                }
            }
            if SnapshotEntry::at(&url, platform).as_ref() != Some(&root) {
                return None;
            }
        }

        Some(Self {
            root,
            digest,
            modified_at: latest,
        })
    }

    pub fn change_reason(&self, path: &Path, platform: &dyn PlatformAdapter) -> Option<String> {
        self.change_reason_detail(path, platform).map(|d| d.reason)
    }

    /// 仅复核条目根身份（卷 ID 与文件 ID 不变）：
    /// 供用户显式风险确认覆盖的活跃会话条目使用——活跃会话目录在扫描后内容持续变化属预期，
    /// 不应因内容变化阻断用户显式覆盖的清理；但根身份变化说明路径上已是另一个目录，仍须拦截。
    pub fn root_identity_change_reason(
        &self,
        path: &Path,
        platform: &dyn PlatformAdapter,
    ) -> Option<SnapshotChangeDetail> {
        let normalized_url = SafetyGuard::normalize_temp_path(path, platform);
        let Some(current_root) = SnapshotEntry::at(&normalized_url, platform) else {
            return Some(SnapshotChangeDetail {
                reason: "无法重新验证条目的文件身份或修改时间，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.snapshotReverifyFailed"),
            });
        };
        if current_root.identity != self.root.identity {
            return Some(SnapshotChangeDetail {
                reason: "条目已被替换，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.itemReplaced"),
            });
        }
        None
    }

    pub fn change_reason_detail(
        &self,
        path: &Path,
        platform: &dyn PlatformAdapter,
    ) -> Option<SnapshotChangeDetail> {
        let Some(current) = Self::capture(path, platform) else {
            return Some(SnapshotChangeDetail {
                reason: "无法重新验证条目的文件身份或修改时间，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.snapshotReverifyFailed"),
            });
        };
        if current.root.identity != self.root.identity {
            return Some(SnapshotChangeDetail {
                reason: "条目已被替换，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.itemReplaced"),
            });
        }
        if current != *self {
            return Some(SnapshotChangeDetail {
                reason: "条目或其内容已更新，请重新扫描".to_string(),
                localized: LocalizedMessage::new("core.cleanup.itemModified"),
            });
        }
        None
    }
}
