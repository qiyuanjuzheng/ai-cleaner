use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use aicleaner_core::inventory::{
    InventoryCleaner, InventoryCleanerError, InventorySourceCatalog, InventorySourceKind,
    McpConfigReader, McpHealthEvaluator, SkillDedupePlanner, SkillDependencyChecker,
    SkillInventoryScanner, SkillKeepRule, SkillScanOutput,
};
use aicleaner_core::platform::{FileTimestamp, PlatformPath};
use aicleaner_core::safety::{SafetyGuard, TrashCleaner};
use aicleaner_core::storage::CleanupOperationKind;

use crate::error::RpcError;
use crate::handlers_scan::append_history;
use crate::params::required_string;
use crate::state::{InventoryPreview, ServerState};
use crate::wire;

fn has_exact_keys(params: &Map<String, Value>, expected: &[&str]) -> bool {
    params.len() == expected.len() && expected.iter().all(|key| params.contains_key(*key))
}

pub fn list_inventory(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !params.is_empty() {
        return Err(RpcError::invalid_params());
    }

    let (
        platform,
        safety_guard,
        command_launcher,
        settings,
        plugin_snapshots,
        trash_performer,
        exclusions,
    ) = {
        let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        state.inventory_preview = None;
        (
            Arc::clone(&state.platform),
            state.safety_guard.clone(),
            Arc::clone(&state.command_launcher),
            state.settings.clone(),
            state.plugin_snapshots.clone(),
            state.cleaner.performer_arc(),
            state.exclusions.clone(),
        )
    };

    let disabled_built_in_ids: HashSet<String> = settings
        .load()
        .map(|s| s.disabled_built_in_client_ids.into_iter().collect())
        .unwrap_or_default();

    let (accepted, rejected) = InventorySourceCatalog::resolve(
        platform.as_ref(),
        &safety_guard,
        &disabled_built_in_ids,
        &plugin_snapshots,
    );

    let scan = SkillInventoryScanner::scan(
        &accepted,
        &platform,
        Some(&safety_guard),
        &|| false,
    );

    // M2: MCP config parse -> health evaluation; Skill dependency check sharing 10s budget.
    let mut mcp_source_statuses = HashMap::new();
    let mut pending_mcp_servers = Vec::new();
    for source in &accepted {
        if source.kind != InventorySourceKind::McpConfig {
            continue;
        }
        let output = McpConfigReader::read(source, platform.as_ref());
        mcp_source_statuses.insert(source.source_id.clone(), output.status);
        pending_mcp_servers.extend(output.servers);
    }

    let probe_start = Instant::now();
    let mcp_servers = McpHealthEvaluator::evaluate(
        &pending_mcp_servers,
        &platform,
        &command_launcher,
        McpHealthEvaluator::TOTAL_BUDGET,
    );
    let elapsed = probe_start.elapsed();
    let remaining_budget = McpHealthEvaluator::TOTAL_BUDGET
        .checked_sub(elapsed)
        .unwrap_or(Duration::ZERO);
    let entities_with_deps = SkillDependencyChecker::check(
        &scan.entities,
        &scan.requires_bins_by_entry_id,
        &platform,
        &command_launcher,
        remaining_budget,
    );

    let mut merged_source_statuses = scan.source_statuses;
    for (source_id, status) in mcp_source_statuses {
        merged_source_statuses.insert(source_id, status);
    }
    let enriched_scan = SkillScanOutput {
        entities: entities_with_deps,
        unlinked_mounts: scan.unlinked_mounts,
        source_statuses: merged_source_statuses,
        requires_bins_by_entry_id: scan.requires_bins_by_entry_id,
    };

    let inventory_guard = safety_guard.with_skill_mount_roots(
        SafetyGuard::skill_mount_root_keys(&accepted, platform.as_ref()),
    );
    let trash_cleaner = Arc::new(TrashCleaner::new(
        inventory_guard.clone(),
        Some(trash_performer),
    ));
    let cleaner = InventoryCleaner::new(
        Arc::clone(&platform),
        inventory_guard,
        trash_cleaner,
        Some(exclusions),
    );

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    state.inventory_preview = None;
    state.inventory_revision += 1;
    let snapshot = SkillDedupePlanner::plan(
        &enriched_scan,
        &accepted,
        platform.platform(),
        SkillKeepRule::KeepAgents,
        rejected,
        state.inventory_revision,
        FileTimestamp::now(),
        mcp_servers,
    );

    let mut paths_by_id: HashMap<String, String> = HashMap::new();
    for source in &snapshot.sources {
        paths_by_id.insert(
            source.source_id.clone(),
            PlatformPath::file_system_path(&PlatformPath::to_path_buf(&source.path)),
        );
    }
    for entity in &snapshot.skill_entities {
        paths_by_id.insert(
            entity.entry_id.clone(),
            PlatformPath::file_system_path(&PlatformPath::to_path_buf(&entity.path)),
        );
        for mount in &entity.mounts {
            paths_by_id.insert(
                mount.entry_id.clone(),
                PlatformPath::file_system_path(&PlatformPath::to_path_buf(&mount.path)),
            );
        }
    }
    for unlinked in &snapshot.unlinked_mounts {
        paths_by_id.insert(
            unlinked.entry_id.clone(),
            PlatformPath::file_system_path(&PlatformPath::to_path_buf(&unlinked.path)),
        );
    }
    for server in &snapshot.mcp_servers {
        paths_by_id.insert(
            server.entry_id.clone(),
            PlatformPath::file_system_path(&PlatformPath::to_path_buf(&server.config_path)),
        );
    }

    let payload = wire::inventory_snapshot(&snapshot);
    state.inventory_snapshot = Some(snapshot);
    state.inventory_paths_by_id = paths_by_id;
    state.inventory_sources = accepted;
    state.inventory_cleaner = Some(cleaner);
    Ok(payload)
}

pub fn resolve_inventory_path(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !has_exact_keys(params, &["entryId"]) {
        return Err(RpcError::invalid_params());
    }
    let entry_id = required_string(params, "entryId")?;
    let path = state
        .inventory_paths_by_id
        .get(entry_id)
        .ok_or_else(RpcError::invalid_params)?;
    Ok(json!({ "path": path }))
}

pub fn preview_inventory_cleanup(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !has_exact_keys(params, &["entryIds"]) {
        return Err(RpcError::invalid_params());
    }
    let raw_ids = params
        .get("entryIds")
        .and_then(Value::as_array)
        .ok_or_else(RpcError::invalid_params)?;
    if raw_ids.is_empty() || raw_ids.len() > 200 {
        return Err(RpcError::invalid_params());
    }
    let mut entry_ids = Vec::with_capacity(raw_ids.len());
    for val in raw_ids {
        let Some(id) = val.as_str() else {
            return Err(RpcError::invalid_params());
        };
        entry_ids.push(id.to_string());
    }

    let (snapshot, cleaner, sources) = {
        let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = state
            .inventory_snapshot
            .as_ref()
            .ok_or_else(RpcError::invalid_params)?
            .clone();
        let cleaner = state
            .inventory_cleaner
            .as_ref()
            .ok_or_else(RpcError::invalid_params)?
            .clone();
        let sources = state.inventory_sources.clone();
        (snapshot, cleaner, sources)
    };

    let prepared = cleaner
        .preview(&entry_ids, &snapshot, &sources)
        .map_err(|err| match err {
            InventoryCleanerError::InvalidEntryIDs(_) => RpcError::invalid_params(),
            InventoryCleanerError::PremiseFailed { reason, message } => RpcError::with_data(
                -32006,
                reason.clone(),
                Some("CONFIRMATION_TOKEN_INVALID"),
                Some(reason),
                Some(message),
            ),
        })?;

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    if state
        .inventory_snapshot
        .as_ref()
        .map(|s| s.revision)
        != Some(snapshot.revision)
    {
        return Err(RpcError::invalid_confirmation());
    }

    let reply = json!({
        "token": prepared.token,
        "revision": prepared.revision,
        "plan": wire::inventory_cleanup_plan(&prepared.plan),
        "totalBytes": prepared.plan.total_bytes,
    });
    state.inventory_preview = Some(InventoryPreview {
        token: prepared.token.clone(),
        prepared,
        sources,
        cleaner,
    });
    Ok(reply)
}

pub fn execute_inventory_cleanup(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !has_exact_keys(params, &["token"]) {
        return Err(RpcError::invalid_params());
    }
    let token = required_string(params, "token")?;

    let (current, snapshot) = {
        let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        let valid_preview = state.inventory_preview.as_ref().is_some_and(|preview| {
            preview.token == token
                && state
                    .inventory_snapshot
                    .as_ref()
                    .is_some_and(|snap| snap.revision == preview.prepared.revision)
        });
        if !valid_preview {
            return Err(RpcError::invalid_confirmation());
        }
        let current = state
            .inventory_preview
            .take()
            .ok_or_else(RpcError::invalid_confirmation)?;
        let snapshot = state
            .inventory_snapshot
            .as_ref()
            .ok_or_else(RpcError::invalid_confirmation)?
            .clone();
        (current, snapshot)
    };

    let result = current
        .cleaner
        .execute(&current.prepared, &snapshot, &current.sources)
        .map_err(|err| match err {
            InventoryCleanerError::InvalidEntryIDs(_) => RpcError::invalid_params(),
            InventoryCleanerError::PremiseFailed { reason, message } => RpcError::with_data(
                -32006,
                reason.clone(),
                Some("CONFIRMATION_TOKEN_INVALID"),
                Some(reason),
                Some(message),
            ),
        })?;

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    if !result.trashed_items.is_empty() {
        state.clear_inventory_state();
        state.inventory_revision += 1;
    }

    let mut reply = Map::new();
    reply.insert("result".to_string(), wire::cleanup(&result));
    append_history(&state, &result, CleanupOperationKind::Cleanup, &mut reply);
    Ok(Value::Object(reply))
}
