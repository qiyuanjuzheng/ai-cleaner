use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::rules::ProfileKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanStage {
    ScanningClients,
    AnalyzingCacheFiles,
    TallyingCleanableSpace,
}

impl ScanStage {
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::ScanningClients => "扫描客户端",
            Self::AnalyzingCacheFiles => "分析缓存文件",
            Self::TallyingCleanableSpace => "统计可释放空间",
        }
    }

    pub const fn ordinal(self) -> usize {
        match self {
            Self::ScanningClients => 0,
            Self::AnalyzingCacheFiles => 1,
            Self::TallyingCleanableSpace => 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanClientDetectionState {
    Detecting,
    Measured,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgressClient {
    pub id: String,
    pub name: String,
    pub symbol_name: String,
    pub accent_token: String,
    pub kind: ProfileKind,
    pub state: ScanClientDetectionState,
    pub cleanable_bytes: i64,
    pub item_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub measured_seq: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgressEvent {
    pub stage: ScanStage,
    pub clients: Vec<ScanProgressClient>,
    pub scanned_file_count: usize,
    pub cleanable_bytes: i64,
    pub is_final: bool,
}

pub type ScanProgressHandler = Arc<dyn Fn(ScanProgressEvent) + Send + Sync>;

struct EmitterState {
    stage: ScanStage,
    clients: HashMap<String, ScanProgressClient>,
    order: Vec<String>,
    next_measured_seq: usize,
    scanned_file_count: usize,
    cleanable_bytes: i64,
    last_stats_emit_at: Option<Instant>,
    has_emitted: bool,
}

/// 扫描进度发布器（1:1 port of Swift `ScanProgressEmitter`）
pub struct ScanProgressEmitter {
    state: Mutex<EmitterState>,
    handler: ScanProgressHandler,
    stats_min_interval: Duration,
}

impl ScanProgressEmitter {
    pub fn new(handler: ScanProgressHandler, stats_min_interval: Duration) -> Self {
        Self {
            state: Mutex::new(EmitterState {
                stage: ScanStage::ScanningClients,
                clients: HashMap::new(),
                order: Vec::new(),
                next_measured_seq: 0,
                scanned_file_count: 0,
                cleanable_bytes: 0,
                last_stats_emit_at: None,
                has_emitted: false,
            }),
            handler,
            stats_min_interval,
        }
    }

    pub fn default_interval(handler: ScanProgressHandler) -> Self {
        Self::new(handler, Duration::from_millis(150))
    }

    pub fn update_stage(&self, stage: ScanStage) {
        let event = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.stage = stage;
            state.has_emitted = true;
            state.last_stats_emit_at = Some(Instant::now());
            Self::make_event(&state, false)
        };
        (self.handler)(event);
    }

    pub fn detect_client(&self, client: ScanProgressClient) {
        let event = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.clients.contains_key(&client.id) {
                return;
            }
            let id = client.id.clone();
            state.clients.insert(id.clone(), client);
            state.order.push(id);
            state.has_emitted = true;
            state.last_stats_emit_at = Some(Instant::now());
            Self::make_event(&state, false)
        };
        (self.handler)(event);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn measure_client(
        &self,
        id: &str,
        name: &str,
        symbol_name: &str,
        accent_token: &str,
        kind: ProfileKind,
        cleanable_bytes: i64,
        item_count: usize,
        insert_if_missing: bool,
    ) {
        let event = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let seq = state.next_measured_seq;
            if let Some(existing) = state.clients.get_mut(id) {
                existing.state = ScanClientDetectionState::Measured;
                let assigned = existing.measured_seq.is_none();
                if assigned {
                    existing.measured_seq = Some(seq);
                }
                existing.cleanable_bytes = cleanable_bytes;
                existing.item_count = item_count;
                if assigned {
                    state.next_measured_seq += 1;
                }
            } else {
                if !insert_if_missing {
                    return;
                }
                state.clients.insert(
                    id.to_string(),
                    ScanProgressClient {
                        id: id.to_string(),
                        name: name.to_string(),
                        symbol_name: symbol_name.to_string(),
                        accent_token: accent_token.to_string(),
                        kind,
                        state: ScanClientDetectionState::Measured,
                        cleanable_bytes,
                        item_count,
                        measured_seq: Some(seq),
                    },
                );
                state.next_measured_seq += 1;
                state.order.push(id.to_string());
            }
            state.has_emitted = true;
            state.last_stats_emit_at = Some(Instant::now());
            Self::make_event(&state, false)
        };
        (self.handler)(event);
    }

    pub fn add_scan_stats(&self, file_count: usize, bytes: i64) {
        let event = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.scanned_file_count = state.scanned_file_count.saturating_add(file_count);
            state.cleanable_bytes = state.cleanable_bytes.saturating_add(bytes.max(0));
            if !state.has_emitted {
                return;
            }
            let now = Instant::now();
            if let Some(last) = state.last_stats_emit_at {
                if now.duration_since(last) < self.stats_min_interval {
                    return;
                }
            }
            state.last_stats_emit_at = Some(now);
            Self::make_event(&state, false)
        };
        (self.handler)(event);
    }

    pub fn flush(&self) {
        let event = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.has_emitted = true;
            Self::make_event(&state, true)
        };
        (self.handler)(event);
    }

    fn make_event(state: &EmitterState, is_final: bool) -> ScanProgressEvent {
        let clients = state
            .order
            .iter()
            .filter_map(|id| state.clients.get(id).cloned())
            .collect();
        ScanProgressEvent {
            stage: state.stage,
            clients,
            scanned_file_count: state.scanned_file_count,
            cleanable_bytes: state.cleanable_bytes,
            is_final,
        }
    }
}
