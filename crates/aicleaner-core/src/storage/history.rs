use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::models::{CleanupResult, ScanCategory, SessionGuardSummary};
use crate::platform::{FileTimestamp, HostPlatformAdapter, PlatformAdapter};
use crate::storage::io::{CoreStorageError, CoreStorageIO};
use crate::utilities::{
    generate_uuid_v4, iso8601_timestamp, parse_iso8601, start_of_day_secs, CoreTextCompare,
};

/// 单次清理中按客户端统计的移入明细（1:1 port of Swift `ClientCleanupDelta`）
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientCleanupDelta {
    #[serde(rename = "clientID")]
    pub client_id: String,
    pub client_name: String,
    pub freed_bytes: i64,
    pub item_count: usize,
}

/// 单次清理中按类别统计的移入明细（1:1 port of Swift `CategoryCleanupDelta`）
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryCleanupDelta {
    pub category: ScanCategory,
    pub freed_bytes: i64,
    pub item_count: usize,
}

/// 历史记录对应的操作类型（旧记录缺省视为普通清理）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CleanupOperationKind {
    Cleanup,
    Uninstall,
    DevCache,
}

/// 单次成功移入系统废纸篓的历史清理记录（1:1 port of Swift `CleanupHistoryRecord`）
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupHistoryRecord {
    pub id: String,
    #[serde(with = "iso8601_timestamp")]
    pub timestamp: FileTimestamp,
    pub freed_bytes: i64,
    pub trashed_count: usize,
    pub client_breakdown: Vec<ClientCleanupDelta>,
    pub category_breakdown: Vec<CategoryCleanupDelta>,
    pub sample_item_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<CleanupOperationKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_guard: Option<SessionGuardSummary>,
}

impl CleanupHistoryRecord {
    pub fn new(
        timestamp: FileTimestamp,
        freed_bytes: i64,
        trashed_count: usize,
        client_breakdown: Vec<ClientCleanupDelta>,
        category_breakdown: Vec<CategoryCleanupDelta>,
        sample_item_names: Vec<String>,
        kind: Option<CleanupOperationKind>,
        session_guard: Option<SessionGuardSummary>,
    ) -> Self {
        Self {
            id: generate_uuid_v4(),
            timestamp,
            freed_bytes: freed_bytes.max(0),
            trashed_count,
            client_breakdown,
            category_breakdown,
            sample_item_names,
            kind,
            session_guard,
        }
    }

    /// 从单次 `CleanupResult` 构造可持久化记录；若本次未成功移入任何条目则返回 `None`。
    pub fn from_result(
        result: &CleanupResult,
        timestamp: Option<FileTimestamp>,
        kind: Option<CleanupOperationKind>,
    ) -> Option<Self> {
        if result.trashed_items.is_empty() {
            return None;
        }

        let mut by_client: HashMap<&str, (&str, i64, usize)> = HashMap::new();
        let mut by_category: HashMap<ScanCategory, (i64, usize)> = HashMap::new();
        for rec in &result.trashed_items {
            let entry = by_client
                .entry(rec.item.client_id.as_str())
                .or_insert((rec.item.client_name.as_str(), 0, 0));
            entry.1 += rec.trashed_bytes;
            entry.2 += 1;

            let cat_entry = by_category.entry(rec.item.category).or_insert((0, 0));
            cat_entry.0 += rec.trashed_bytes;
            cat_entry.1 += 1;
        }

        let mut client_breakdown: Vec<ClientCleanupDelta> = by_client
            .into_iter()
            .map(|(client_id, (client_name, freed_bytes, item_count))| ClientCleanupDelta {
                client_id: client_id.to_string(),
                client_name: client_name.to_string(),
                freed_bytes,
                item_count,
            })
            .collect();
        client_breakdown.sort_by(|lhs, rhs| {
            rhs.freed_bytes
                .cmp(&lhs.freed_bytes)
                .then_with(|| CoreTextCompare::case_insensitive_cmp(&lhs.client_name, &rhs.client_name))
        });

        let mut category_breakdown: Vec<CategoryCleanupDelta> = by_category
            .into_iter()
            .map(|(category, (freed_bytes, item_count))| CategoryCleanupDelta {
                category,
                freed_bytes,
                item_count,
            })
            .collect();
        category_breakdown.sort_by(|lhs, rhs| rhs.freed_bytes.cmp(&lhs.freed_bytes));

        let mut by_size = result.trashed_items.clone();
        by_size.sort_by(|a, b| b.trashed_bytes.cmp(&a.trashed_bytes));
        let sample_item_names: Vec<String> = by_size
            .into_iter()
            .take(3)
            .map(|r| r.item.display_name)
            .collect();

        let session_guard = if result.session_guard.is_empty() {
            None
        } else {
            Some(result.session_guard.clone())
        };

        Some(Self::new(
            timestamp.unwrap_or(result.completed_at),
            result.freed_bytes,
            result.trashed_count(),
            client_breakdown,
            category_breakdown,
            sample_item_names,
            kind,
            session_guard,
        ))
    }
}

/// Custom deserialize matching Swift `CleanupHistoryRecord.init(from:)`:
/// clamps negative counts/bytes to 0, tolerates unknown `kind` as `None`.
impl<'de> Deserialize<'de> for CleanupHistoryRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => return Err(serde::de::Error::custom("expected CleanupHistoryRecord object")),
        };

        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| serde::de::Error::missing_field("id"))?
            .to_string();
        let ts_str = obj
            .get("timestamp")
            .and_then(Value::as_str)
            .ok_or_else(|| serde::de::Error::missing_field("timestamp"))?;
        let timestamp = parse_iso8601(ts_str)
            .ok_or_else(|| serde::de::Error::custom(format!("invalid timestamp: {ts_str}")))?;
        let freed_bytes = obj
            .get("freedBytes")
            .and_then(Value::as_i64)
            .ok_or_else(|| serde::de::Error::missing_field("freedBytes"))?
            .max(0);
        let trashed_count = obj
            .get("trashedCount")
            .and_then(Value::as_i64)
            .ok_or_else(|| serde::de::Error::missing_field("trashedCount"))?
            .max(0) as usize;

        let client_breakdown: Vec<ClientCleanupDelta> = serde_json::from_value(
            obj.get("clientBreakdown")
                .cloned()
                .ok_or_else(|| serde::de::Error::missing_field("clientBreakdown"))?,
        )
        .map_err(serde::de::Error::custom)?;
        let category_breakdown: Vec<CategoryCleanupDelta> = serde_json::from_value(
            obj.get("categoryBreakdown")
                .cloned()
                .ok_or_else(|| serde::de::Error::missing_field("categoryBreakdown"))?,
        )
        .map_err(serde::de::Error::custom)?;
        let sample_item_names: Vec<String> = serde_json::from_value(
            obj.get("sampleItemNames")
                .cloned()
                .ok_or_else(|| serde::de::Error::missing_field("sampleItemNames"))?,
        )
        .map_err(serde::de::Error::custom)?;

        let kind = obj
            .get("kind")
            .and_then(Value::as_str)
            .and_then(|raw| match raw {
                "cleanup" => Some(CleanupOperationKind::Cleanup),
                "uninstall" => Some(CleanupOperationKind::Uninstall),
                "devCache" => Some(CleanupOperationKind::DevCache),
                _ => None,
            });

        let session_guard = match obj.get("sessionGuard") {
            Some(v) if !v.is_null() => {
                Some(serde_json::from_value::<SessionGuardSummary>(v.clone()).map_err(serde::de::Error::custom)?)
            }
            _ => None,
        };

        Ok(Self {
            id,
            timestamp,
            freed_bytes,
            trashed_count,
            client_breakdown,
            category_breakdown,
            sample_item_names,
            kind,
            session_guard,
        })
    }
}

/// 趋势图时间窗口
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CleanupTrendRange {
    Days7,
    Days30,
    Days90,
    AllTime,
}

impl CleanupTrendRange {
    pub const fn day_span(self) -> Option<i64> {
        match self {
            Self::Days7 => Some(7),
            Self::Days30 => Some(30),
            Self::Days90 => Some(90),
            Self::AllTime => None,
        }
    }
}

/// 趋势图指标展示模式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CleanupTrendMetricMode {
    Cumulative,
    Daily,
}

impl CleanupTrendMetricMode {
    pub const fn bytes(self, point: &CleanupTrendPoint) -> i64 {
        match self {
            Self::Cumulative => point.cumulative_freed_bytes,
            Self::Daily => point.daily_freed_bytes,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CleanupTrendPoint {
    pub date: FileTimestamp,
    pub daily_freed_bytes: i64,
    pub cumulative_freed_bytes: i64,
    pub cleanup_runs: usize,
    pub trashed_count: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ClientSavingsSummary {
    pub client_id: String,
    pub client_name: String,
    pub total_freed_bytes: i64,
    pub item_count: usize,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CleanupHistorySummary {
    pub range: CleanupTrendRange,
    pub total_freed_bytes: i64,
    pub range_freed_bytes: i64,
    pub total_runs: usize,
    pub range_runs: usize,
    pub total_trashed_items: usize,
    pub range_trashed_items: usize,
    pub largest_single_run_bytes: i64,
    pub average_per_run_bytes: i64,
    pub uses_weekly_buckets: bool,
    pub points: Vec<CleanupTrendPoint>,
    pub top_clients: Vec<ClientSavingsSummary>,
    pub recent_records: Vec<CleanupHistoryRecord>,
}

impl CleanupHistorySummary {
    pub const fn is_empty(&self) -> bool {
        self.total_runs == 0
    }
}

/// 纯函数历史统计与趋势聚合引擎（1:1 port of Swift `CleanupHistoryAnalytics`）
pub struct CleanupHistoryAnalytics;

impl CleanupHistoryAnalytics {
    pub fn summarize(
        records: &[CleanupHistoryRecord],
        range: CleanupTrendRange,
        reference_date: FileTimestamp,
        tz_offset_secs: i64,
    ) -> CleanupHistorySummary {
        let mut sorted_asc = records.to_vec();
        sorted_asc.sort_by_key(|r| r.timestamp);

        let total_freed_bytes: i64 = sorted_asc
            .iter()
            .fold(0i64, |acc, r| acc.saturating_add(r.freed_bytes));
        let total_runs = sorted_asc.len();
        let total_trashed_items: usize = sorted_asc.iter().map(|r| r.trashed_count).sum();
        let largest_single_run_bytes = sorted_asc
            .iter()
            .map(|r| r.freed_bytes)
            .max()
            .unwrap_or(0);
        let average_per_run_bytes = if total_runs > 0 {
            total_freed_bytes / total_runs as i64
        } else {
            0
        };

        let today_start = start_of_day_secs(reference_date.seconds, tz_offset_secs);

        let window_start = if let Some(span) = range.day_span() {
            today_start - (span - 1) * 86_400
        } else if let Some(earliest) = sorted_asc.first() {
            let earliest_day = start_of_day_secs(earliest.timestamp.seconds, tz_offset_secs);
            let min_span_start = today_start - 6 * 86_400;
            earliest_day.min(min_span_start)
        } else {
            today_start - 6 * 86_400
        };

        let mut baseline_cumulative: i64 = 0;
        let mut in_range_records: Vec<CleanupHistoryRecord> = Vec::new();
        for record in &sorted_asc {
            let day = start_of_day_secs(record.timestamp.seconds, tz_offset_secs);
            if day < window_start {
                baseline_cumulative = baseline_cumulative.saturating_add(record.freed_bytes);
            } else {
                in_range_records.push(record.clone());
            }
        }

        let range_freed_bytes: i64 = in_range_records
            .iter()
            .fold(0i64, |acc, r| acc.saturating_add(r.freed_bytes));
        let range_runs = in_range_records.len();
        let range_trashed_items: usize = in_range_records.iter().map(|r| r.trashed_count).sum();

        let mut daily_buckets: BTreeMap<i64, (i64, usize, usize)> = BTreeMap::new();
        for record in &in_range_records {
            let raw_day = start_of_day_secs(record.timestamp.seconds, tz_offset_secs);
            let day = raw_day.min(today_start);
            let entry = daily_buckets.entry(day).or_insert((0, 0, 0));
            entry.0 = entry.0.saturating_add(record.freed_bytes);
            entry.1 += 1;
            entry.2 += record.trashed_count;
        }

        let day_diff = ((today_start - window_start) / 86_400).max(0);
        let mut points: Vec<CleanupTrendPoint> = Vec::new();
        let mut running_cumulative = baseline_cumulative;

        let uses_weekly_buckets = range == CleanupTrendRange::AllTime && day_diff > 180;
        if uses_weekly_buckets {
            let mut cursor = window_start;
            while cursor <= today_start {
                let next_cursor = cursor + 7 * 86_400;
                let mut bucket_bytes: i64 = 0;
                let mut bucket_runs: usize = 0;
                let mut bucket_items: usize = 0;
                for (&day, &(bytes, runs, items)) in daily_buckets.range(cursor..next_cursor) {
                    let _ = day;
                    bucket_bytes = bucket_bytes.saturating_add(bytes);
                    bucket_runs += runs;
                    bucket_items += items;
                }
                running_cumulative = running_cumulative.saturating_add(bucket_bytes);
                points.push(CleanupTrendPoint {
                    date: FileTimestamp::from_secs(cursor),
                    daily_freed_bytes: bucket_bytes,
                    cumulative_freed_bytes: running_cumulative,
                    cleanup_runs: bucket_runs,
                    trashed_count: bucket_items,
                });
                cursor = next_cursor;
            }
        } else {
            for offset in 0..=day_diff {
                let day = window_start + offset * 86_400;
                let (bytes, runs, items) = daily_buckets.get(&day).copied().unwrap_or((0, 0, 0));
                running_cumulative = running_cumulative.saturating_add(bytes);
                points.push(CleanupTrendPoint {
                    date: FileTimestamp::from_secs(day),
                    daily_freed_bytes: bytes,
                    cumulative_freed_bytes: running_cumulative,
                    cleanup_runs: runs,
                    trashed_count: items,
                });
            }
        }

        let ranking_source = if in_range_records.is_empty() {
            &sorted_asc
        } else {
            &in_range_records
        };
        let mut client_totals: HashMap<&str, (&str, i64, usize)> = HashMap::new();
        for record in ranking_source {
            for delta in &record.client_breakdown {
                let entry = client_totals
                    .entry(delta.client_id.as_str())
                    .or_insert((delta.client_name.as_str(), 0, 0));
                entry.1 = entry.1.saturating_add(delta.freed_bytes);
                entry.2 += delta.item_count;
            }
        }
        let client_sum: i64 = client_totals
            .values()
            .fold(0i64, |acc, (_, bytes, _)| acc.saturating_add(*bytes))
            .max(1);
        let mut top_clients: Vec<ClientSavingsSummary> = client_totals
            .into_iter()
            .map(|(client_id, (client_name, bytes, items))| ClientSavingsSummary {
                client_id: client_id.to_string(),
                client_name: client_name.to_string(),
                total_freed_bytes: bytes,
                item_count: items,
                share: bytes as f64 / client_sum as f64,
            })
            .collect();
        top_clients.sort_by(|lhs, rhs| {
            rhs.total_freed_bytes
                .cmp(&lhs.total_freed_bytes)
                .then_with(|| CoreTextCompare::case_insensitive_cmp(&lhs.client_name, &rhs.client_name))
        });

        let mut recent_records = in_range_records;
        recent_records.reverse();

        CleanupHistorySummary {
            range,
            total_freed_bytes,
            range_freed_bytes,
            total_runs,
            range_runs,
            total_trashed_items,
            range_trashed_items,
            largest_single_run_bytes,
            average_per_run_bytes,
            uses_weekly_buckets,
            points,
            top_clients,
            recent_records,
        }
    }
}

/// 持久化管理历史清理空间统计记录（1:1 port of Swift `CleanupHistoryStore`）
#[derive(Debug, Clone)]
pub struct CleanupHistoryStore {
    storage_path: PathBuf,
}

impl CleanupHistoryStore {
    pub fn new(storage_path: PathBuf) -> Self {
        Self { storage_path }
    }

    pub fn for_platform(platform: &dyn PlatformAdapter) -> Self {
        Self {
            storage_path: platform.user_data_directory().join("cleanup-history.json"),
        }
    }

    pub fn default_host() -> Self {
        Self::for_platform(&HostPlatformAdapter::new())
    }

    pub fn storage_path(&self) -> &Path {
        &self.storage_path
    }

    pub fn load(&self) -> Vec<CleanupHistoryRecord> {
        self.load_checked().unwrap_or_default()
    }

    pub fn load_checked(&self) -> Result<Vec<CleanupHistoryRecord>, CoreStorageError> {
        let mut records =
            CoreStorageIO::read_json::<Vec<CleanupHistoryRecord>>(&self.storage_path, true)?
                .unwrap_or_default();
        records.sort_by_key(|r| r.timestamp);
        Ok(records)
    }

    pub fn record(
        &self,
        result: &CleanupResult,
        timestamp: Option<FileTimestamp>,
        kind: Option<CleanupOperationKind>,
    ) -> Result<Option<CleanupHistoryRecord>, CoreStorageError> {
        let Some(entry) = CleanupHistoryRecord::from_result(result, timestamp, kind) else {
            return Ok(None);
        };
        self.append(entry.clone())?;
        Ok(Some(entry))
    }

    pub fn append(
        &self,
        record: CleanupHistoryRecord,
    ) -> Result<Vec<CleanupHistoryRecord>, CoreStorageError> {
        let mut existing = self.load_checked()?;
        existing.push(record);
        existing.sort_by_key(|r| r.timestamp);
        self.save(&existing)?;
        Ok(existing)
    }

    pub fn delete(&self, id: &str) -> Result<Vec<CleanupHistoryRecord>, CoreStorageError> {
        let mut existing = self.load_checked()?;
        existing.retain(|r| r.id != id);
        self.save(&existing)?;
        Ok(existing)
    }

    pub fn clear_all(&self) -> Result<(), CoreStorageError> {
        let _ = self.load_checked()?;
        self.save(&[])
    }

    pub fn save(&self, records: &[CleanupHistoryRecord]) -> Result<(), CoreStorageError> {
        CoreStorageIO::write_json(&records, &self.storage_path)
    }
}
