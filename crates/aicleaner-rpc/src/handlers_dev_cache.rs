use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

use aicleaner_core::dev_cache::{DevCacheCleaner, DevCacheCleanerError, DevCacheScanner};
use aicleaner_core::platform::PlatformPath;

use crate::error::RpcError;
use crate::params::{reject_unknown_fields, required_string};
use crate::state::{DevCachePreview, ServerState};

fn make_dev_cache_scanner(state: &ServerState) -> DevCacheScanner {
    DevCacheScanner::new(
        Arc::clone(&state.platform),
        Some(state.safety_guard.clone()),
        None,
        Some(state.repo_roots.clone()),
        Some(state.project_protection.clone()),
        Some(state.exclusions.clone()),
        None,
        Some(Arc::clone(&state.command_launcher)),
        None,
    )
}

fn make_dev_cache_cleaner(state: &ServerState) -> DevCacheCleaner {
    let scanner = make_dev_cache_scanner(state);
    DevCacheCleaner::new(
        Arc::clone(&state.platform),
        Some(scanner),
        Some(state.safety_guard.clone()),
        Some(state.cleaner.performer_arc()),
        None,
        Some(Arc::clone(&state.command_launcher)),
        None,
        Some(state.project_protection.clone()),
        Some(state.exclusions.clone()),
        Some(state.history.clone()),
        None,
        None,
        None,
    )
}

fn required_dev_cache_item_ids(params: &Map<String, Value>) -> Result<Vec<String>, RpcError> {
    let arr = params
        .get("itemIDs")
        .and_then(Value::as_array)
        .ok_or_else(RpcError::invalid_params)?;
    if arr.is_empty() || arr.len() > 200 {
        return Err(RpcError::invalid_params());
    }
    let mut item_ids = Vec::with_capacity(arr.len());
    for value in arr {
        match value.as_str() {
            Some(id) if !id.is_empty() => item_ids.push(id.to_string()),
            _ => return Err(RpcError::invalid_params()),
        }
    }
    Ok(item_ids)
}

fn has_exact_keys(params: &Map<String, Value>, expected: &[&str]) -> bool {
    params.len() == expected.len() && expected.iter().all(|key| params.contains_key(*key))
}

pub fn scan_dev_caches(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    reject_unknown_fields(params, &["forceRefresh"])?;
    let force_refresh = match params.get("forceRefresh") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(RpcError::invalid_params()),
    };

    let scanner = {
        let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        if !force_refresh {
            if let Some(ref cached) = state.latest_dev_cache_snapshot {
                return serde_json::to_value(&cached.snapshot)
                    .map_err(|_| RpcError::internal_error());
            }
        }
        make_dev_cache_scanner(&state)
    };

    let scanned = scanner.scan(None, &|| false);
    let payload = serde_json::to_value(&scanned.snapshot).map_err(|_| RpcError::internal_error())?;

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    state.latest_dev_cache_snapshot = Some(scanned);
    state.latest_dev_cache_preview = None;
    Ok(payload)
}

pub fn preview_dev_cache_cleanup(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !has_exact_keys(params, &["snapshotID", "itemIDs"]) {
        return Err(RpcError::invalid_params());
    }
    let snapshot_id = required_string(params, "snapshotID")?;
    let item_ids = required_dev_cache_item_ids(params)?;

    let (snapshot, cleaner) = {
        let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = match state.latest_dev_cache_snapshot.as_ref() {
            Some(snapshot) if snapshot.snapshot.snapshot_id == snapshot_id => snapshot.clone(),
            _ => return Err(RpcError::invalid_params()),
        };
        (snapshot, make_dev_cache_cleaner(&state))
    };

    let preview_result = cleaner
        .preview(&snapshot, &item_ids)
        .map_err(|err| match err {
            DevCacheCleanerError::UnknownSnapshot | DevCacheCleanerError::InvalidItemIDs(_) => {
                RpcError::invalid_params()
            }
        })?;

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    if state
        .latest_dev_cache_snapshot
        .as_ref()
        .is_some_and(|current| current.snapshot.snapshot_id == snapshot_id)
    {
        state.latest_dev_cache_preview = Some(DevCachePreview {
            snapshot_id: snapshot_id.to_string(),
            requested_item_ids: item_ids.into_iter().collect(),
        });
    }

    serde_json::to_value(&preview_result).map_err(|_| RpcError::internal_error())
}

pub fn execute_dev_cache_cleanup(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !has_exact_keys(params, &["snapshotID", "itemIDs"]) {
        return Err(RpcError::invalid_params());
    }
    let snapshot_id = required_string(params, "snapshotID")?;
    let item_ids = required_dev_cache_item_ids(params)?;

    let (snapshot, cleaner) = {
        let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = match state.latest_dev_cache_snapshot.as_ref() {
            Some(snapshot) if snapshot.snapshot.snapshot_id == snapshot_id => snapshot.clone(),
            _ => return Err(RpcError::invalid_params()),
        };

        let requested_set: HashSet<String> = item_ids.iter().cloned().collect();
        let preview_valid = state.latest_dev_cache_preview.as_ref().is_some_and(|pending| {
            pending.snapshot_id == snapshot_id
                && requested_set.is_subset(&pending.requested_item_ids)
        });
        if !preview_valid {
            return Err(RpcError::invalid_confirmation());
        }
        state.latest_dev_cache_preview = None;
        (snapshot, make_dev_cache_cleaner(&state))
    };

    let (result, refreshed) = cleaner
        .execute(&snapshot, &item_ids)
        .map_err(|err| match err {
            DevCacheCleanerError::UnknownSnapshot | DevCacheCleanerError::InvalidItemIDs(_) => {
                RpcError::invalid_params()
            }
        })?;

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    state.latest_dev_cache_snapshot = Some(refreshed);
    serde_json::to_value(&result).map_err(|_| RpcError::internal_error())
}

pub fn resolve_dev_cache_path(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !has_exact_keys(params, &["snapshotID", "itemID"]) {
        return Err(RpcError::invalid_params());
    }
    let snapshot_id = required_string(params, "snapshotID")?;
    let item_id = required_string(params, "itemID")?;
    let entry = state
        .latest_dev_cache_snapshot
        .as_ref()
        .filter(|snapshot| snapshot.snapshot.snapshot_id == snapshot_id)
        .and_then(|snapshot| snapshot.entries_by_id.get(item_id))
        .ok_or_else(RpcError::invalid_params)?;
    Ok(json!({
        "path": PlatformPath::file_system_path(&entry.candidate.cache_path)
    }))
}
