use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use crate::models::{LocalizedMessage, LocalizedParam, SessionActivityReason};
use crate::platform::{FileKind, FileTimestamp, PlatformAdapter};

/// 活跃会话守卫的判定结果：`reasons` 非空即表示该目录属于活跃（受保护）会话。
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct SessionActivityVerdict {
    pub reasons: Vec<SessionActivityReason>,
}

impl SessionActivityVerdict {
    pub fn inactive() -> Self {
        Self {
            reasons: Vec::new(),
        }
    }

    pub fn is_active(&self) -> bool {
        !self.reasons.is_empty()
    }
}

/// 稳定原因键：核心通用默认探测与各内置 client 模块共用，前端按键本地化。
pub mod session_activity_reason_key {
    pub const RECENT_ACTIVITY_WINDOW: &str = "recentActivityWindow";
    pub const OWNERSHIP_REGISTRY_ACTIVE: &str = "ownershipRegistryActive";
}

/// 会话活跃守卫契约（1:1 port of Swift `SessionActivityGuard`）。
pub trait SessionActivityGuard: Send + Sync {
    fn evaluate_activity(
        &self,
        session_directory: &Path,
        modified_at: Option<FileTimestamp>,
        reference_now: FileTimestamp,
    ) -> SessionActivityVerdict;
}

/// 核心通用默认活跃探测实现：受管标记文件（身份）+ 最近活动时间窗口（活跃性）。
#[derive(Clone)]
pub struct MarkerRecencyActivityDetector {
    platform: Arc<dyn PlatformAdapter>,
    pub managed_marker_names: HashSet<String>,
    pub active_window_hours: i64,
}

impl MarkerRecencyActivityDetector {
    pub fn new(
        platform: Arc<dyn PlatformAdapter>,
        managed_marker_names: HashSet<String>,
        active_window_hours: i64,
    ) -> Self {
        Self {
            platform,
            managed_marker_names,
            active_window_hours: active_window_hours.max(0),
        }
    }

    fn has_managed_marker(&self, directory: &Path) -> bool {
        for marker in &self.managed_marker_names {
            let marker_path = directory.join(marker);
            let Ok(identity) = self.platform.identity(&marker_path) else {
                continue;
            };
            // 只认常规文件或目录本体，绝不穿透符号链接/重解析点
            if matches!(identity.kind, FileKind::Regular | FileKind::Directory) {
                return true;
            }
        }
        false
    }
}

impl SessionActivityGuard for MarkerRecencyActivityDetector {
    fn evaluate_activity(
        &self,
        session_directory: &Path,
        modified_at: Option<FileTimestamp>,
        reference_now: FileTimestamp,
    ) -> SessionActivityVerdict {
        if !self.has_managed_marker(session_directory) {
            return SessionActivityVerdict::inactive();
        }
        if self.active_window_hours <= 0 {
            return SessionActivityVerdict::inactive();
        }
        let Some(modified_at) = modified_at else {
            return SessionActivityVerdict::inactive();
        };

        let window_start = reference_now.adding_secs(-self.active_window_hours * 3600);
        if modified_at < window_start {
            return SessionActivityVerdict::inactive();
        }

        SessionActivityVerdict {
            reasons: vec![SessionActivityReason {
                key: session_activity_reason_key::RECENT_ACTIVITY_WINDOW.to_string(),
                detail: Some(self.active_window_hours.to_string()),
                message: Some(LocalizedMessage::with_param(
                    "core.sessionGuard.recentActivityWindow",
                    "hours",
                    LocalizedParam::Int(self.active_window_hours),
                )),
            }],
        }
    }
}
