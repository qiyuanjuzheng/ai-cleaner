use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use aicleaner_core::models::{CleanableItem, CleanupRecommendation, ScanCategory};
use aicleaner_core::platform::{FileTimestamp, PlatformPath};
use aicleaner_core::safety::{FileCleanupSnapshot, TrashOptions};
use aicleaner_core::scan::{
    CleanupSelectionSummary, DefaultWorktreeCleanupHook, GitWorktreeService, ProjectSpaceID,
    ScanItemAge, ScanItemBuckets, ScanItemFilter, ScanItemGroupBy, ScanItemProjectBuckets,
    ScanItemSelection, ScanItemSort, ScanProgressEvent, ScanProgressHandler, ScanRequest,
    SelectionToggle,
};
use aicleaner_core::storage::{CleanupOperationKind, ExcludedItemMatcher};
use aicleaner_core::utilities::generate_uuid_v4;

use crate::error::RpcError;
use crate::params::{
    optional_bool, optional_enum, optional_enum_set, optional_i64, optional_string,
    optional_string_set, reject_unknown_fields, required_ids, required_string, ParseWireEnum,
};
use crate::state::{
    CachedQuery, CleanupPreview, ProjectScope, QueryCacheKey, ScanSession, ScopedItems,
    ServerState,
};
use crate::wire;
use crate::{EmitFn, PostEmitAction};

const PROGRESS_THROTTLE: Duration = Duration::from_millis(150);

pub fn required_session(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<ScanSession, RpcError> {
    let id = required_string(params, "scanId")?;
    if let Some(ref session) = state.session {
        if session.id == id {
            return Ok(session.clone());
        }
    }
    if state.active_scan_id.as_deref() == Some(id) {
        return Err(RpcError::scan_not_ready());
    }
    Err(RpcError::scan_not_found())
}

pub fn required_item(id: &str, scan: &ScanSession) -> Result<CleanableItem, RpcError> {
    scan.items_by_id
        .get(id)
        .cloned()
        .ok_or_else(RpcError::invalid_params)
}

pub fn start_scan(
    state_arc: &Arc<Mutex<ServerState>>,
    emit: &EmitFn,
    post_actions: &mut Vec<PostEmitAction>,
) -> Result<Value, RpcError> {
    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    if state.active_scan_id.is_some() {
        return Err(RpcError::scan_in_progress());
    }

    let id = generate_uuid_v4();
    let configured_repo_roots = state
        .repo_roots
        .load_checked()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    // Apply project rules in Session so their rows and snapshots can be restored without rescanning.
    let excluded_items: Vec<_> = state
        .exclusions
        .load_checked()
        .map_err(|e| RpcError::from_storage_error(&e))?
        .into_iter()
        .filter(|r| r.is_project != Some(true))
        .collect();

    let scanner = Arc::clone(&state.scanner);
    let cancel_flag = Arc::new(AtomicBool::new(false));
    state.active_scan_id = Some(id.clone());
    state.active_scan_cancel_flag = Some(Arc::clone(&cancel_flag));
    state.last_progress_at = None;
    state.session = None;
    state.cached_queries.clear();
    state.replace_selection(HashSet::new());
    state.preview = None;
    state.uninstall_preview = None;

    let state_bg = Arc::clone(state_arc);
    let emit_bg = Arc::clone(emit);
    let scan_id_bg = id.clone();
    let cancel_bg = Arc::clone(&cancel_flag);
    let state_join_slot = Arc::clone(state_arc);

    // Spawn the scan thread strictly AFTER the `scan.start` reply is emitted so fast scans
    // cannot overtake the `scan.start` response on stdout.
    post_actions.push(Box::new(move || {
        let handle = std::thread::spawn(move || {
            let progress_state = Arc::clone(&state_bg);
            let progress_emit = Arc::clone(&emit_bg);
            let progress_scan_id = scan_id_bg.clone();
            let progress_cancel = Arc::clone(&cancel_bg);

            let on_progress: ScanProgressHandler = Arc::new(move |event: ScanProgressEvent| {
                if progress_cancel.load(Ordering::Relaxed) {
                    return;
                }
                let should_send = {
                    let mut guard = progress_state.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.active_scan_id.as_deref() != Some(progress_scan_id.as_str()) {
                        false
                    } else {
                        let now = Instant::now();
                        if let Some(last) = guard.last_progress_at {
                            if now.saturating_duration_since(last) < PROGRESS_THROTTLE {
                                false
                            } else {
                                guard.last_progress_at = Some(now);
                                true
                            }
                        } else {
                            guard.last_progress_at = Some(now);
                            true
                        }
                    }
                };
                if should_send {
                    progress_emit(json!({
                        "jsonrpc": "2.0",
                        "method": "scan.progress",
                        "params": wire::progress(&event, &progress_scan_id),
                    }));
                }
            });

            let is_cancelled = || cancel_bg.load(Ordering::Relaxed);
            let report = scanner.scan_with_request(ScanRequest {
                repo_roots: &configured_repo_roots,
                excluded_items: &excluded_items,
                now: None,
                on_progress: Some(on_progress),
                is_cancelled: &is_cancelled,
            });

            let mut snapshots: HashMap<String, FileCleanupSnapshot> = HashMap::new();
            let mut missing_snapshots = 0usize;
            for item in report.all_displayed_items() {
                if item.hard_protection_reason.is_some() {
                    continue;
                }
                if is_cancelled() {
                    break;
                }
                if let Some(captured) = item.cleanup_snapshot {
                    snapshots.insert(item.id.clone(), captured);
                } else {
                    missing_snapshots += 1;
                }
            }
            if missing_snapshots > 0 && !is_cancelled() {
                eprintln!("aicleaner-core: SCAN_SNAPSHOT_MISSING {missing_snapshots} item(s)");
            }

            let cancelled = is_cancelled();
            let notification = {
                let mut guard = state_bg.lock().unwrap_or_else(|e| e.into_inner());
                if guard.active_scan_id.as_deref() != Some(scan_id_bg.as_str()) {
                    return;
                }
                let was_cancelled = cancelled
                    || guard
                        .active_scan_cancel_flag
                        .as_ref()
                        .is_some_and(|f| f.load(Ordering::Relaxed));
                guard.active_scan_id = None;
                guard.active_scan_cancel_flag = None;

                let mut params = Map::new();
                params.insert("scanId".to_string(), json!(scan_id_bg));
                params.insert("status".to_string(), json!("cancelled"));
                params.insert("summary".to_string(), Value::Null);

                if !was_cancelled {
                    let load_result = (|| -> Result<_, aicleaner_core::storage::CoreStorageError> {
                        let paths = guard.project_protection.load()?;
                        let project_spaces = guard.project_protection.load_project_spaces()?;
                        let excluded = guard.exclusions.load_checked()?;
                        Ok((paths, project_spaces, excluded))
                    })();
                    match load_result {
                        Ok((paths, project_spaces, excluded)) => {
                            let next = ScanSession::new(
                                scan_id_bg.clone(),
                                report,
                                snapshots,
                                paths,
                                project_spaces,
                                excluded,
                                guard.platform.as_ref(),
                            );
                            let summary_val = wire::summary(&next.report, guard.platform.as_ref());
                            guard.session = Some(next);
                            guard.cached_queries.clear();
                            guard.report_revision += 1;
                            params.insert("status".to_string(), json!("completed"));
                            params.insert("summary".to_string(), summary_val);
                        }
                        Err(err) => {
                            params.insert("status".to_string(), json!("failed"));
                            params.insert(
                                "error".to_string(),
                                RpcError::from_storage_error(&err).to_json(),
                            );
                        }
                    }
                }
                params.insert("reportRevision".to_string(), json!(guard.report_revision));
                json!({
                    "jsonrpc": "2.0",
                    "method": "scan.completed",
                    "params": Value::Object(params),
                })
            };

            emit_bg(notification);
        });

        let mut guard = state_join_slot.lock().unwrap_or_else(|e| e.into_inner());
        guard.scan_thread = Some(handle);
    }));

    Ok(json!({ "scanId": id }))
}

pub fn cancel_scan(state: &mut ServerState, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let scan_id = required_string(params, "scanId")?;
    if state.active_scan_id.as_deref() != Some(scan_id) {
        return Err(RpcError::scan_not_found());
    }
    if let Some(ref flag) = state.active_scan_cancel_flag {
        flag.store(true, Ordering::SeqCst);
    }
    Ok(json!({}))
}

pub fn report_summary(state: &ServerState, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let scan = required_session(state, params)?;
    Ok(wire::summary(&scan.report, state.platform.as_ref()))
}

pub fn clients_list(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let (scan, planner) = {
        let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        let scan = required_session(&state, params)?;
        (scan, state.uninstall_planner.clone())
    };
    let statuses = planner.install_statuses();
    let clients: Vec<Value> = scan
        .report
        .client_summaries
        .iter()
        .map(|client| {
            let install_status = statuses
                .get(client.id())
                .map(|s| (s.installed, s.running));
            wire::client(client, install_status)
        })
        .collect();
    Ok(json!({ "clients": clients }))
}

pub fn scoped_items(
    state: &ServerState,
    params: &Map<String, Value>,
    scan: &ScanSession,
    project: Option<ProjectScope>,
) -> Result<ScopedItems, RpcError> {
    let mut project_scope = project;
    let mut is_project_space_scope = false;

    let all: Vec<CleanableItem> = if let Some(ref proj) = project_scope {
        crate::handlers_stores::project_sessions(proj, scan)
    } else if let Some(value) = params.get("scope").filter(|v| !v.is_null()) {
        let scope = value.as_object().ok_or_else(RpcError::invalid_params)?;
        match required_string(scope, "kind")? {
            "all" => scan.report.all_displayed_items(),
            "worktrees" => scan
                .report
                .all_displayed_items()
                .into_iter()
                .filter(|i| i.worktree_subpath.is_some())
                .collect(),
            "client" => {
                let id = required_string(scope, "clientId")?;
                scan.report
                    .client_summaries
                    .iter()
                    .find(|c| c.id() == id)
                    .map(|c| c.all_displayed_items().cloned().collect())
                    .unwrap_or_default()
            }
            "clientProjects" => {
                let client_id = required_string(scope, "clientId")?;
                let id = required_string(scope, "projectId")?;
                let proj = crate::handlers_stores::required_project(id, scan)?;
                let pscope = ProjectScope {
                    project: proj,
                    client_id: Some(client_id.to_string()),
                };
                let sessions = crate::handlers_stores::project_sessions(&pscope, scan);
                project_scope = Some(pscope);
                sessions
            }
            "projectSpace" => {
                if scope.contains_key("clientId") {
                    return Err(RpcError::invalid_params());
                }
                let id = required_string(scope, "projectId")?;
                let space_id = scan
                    .report
                    .project_space_index
                    .project_for_wire_value(id)
                    .ok_or_else(RpcError::invalid_params)?;
                is_project_space_scope = true;
                let displayed = scan.report.all_displayed_items();
                scan.report
                    .project_space_index
                    .items(space_id, &displayed, Some(state.platform.as_ref()))
            }
            _ => return Err(RpcError::invalid_params()),
        }
    } else {
        scan.report.all_displayed_items()
    };

    let filter_map = match params.get("filter") {
        None | Some(Value::Null) => None,
        Some(Value::Object(map)) => Some(map),
        Some(_) => return Err(RpcError::invalid_params()),
    };

    let empty_map = Map::new();
    let values = filter_map.unwrap_or(&empty_map);
    let filter = ScanItemFilter {
        search: optional_string(values, "search")?
            .unwrap_or("")
            .trim()
            .to_lowercase(),
        category: optional_enum::<ScanCategory>(values, "category")?,
        recommendation: optional_enum::<CleanupRecommendation>(values, "recommendation")?,
        age: optional_enum::<ScanItemAge>(values, "age")?.unwrap_or(ScanItemAge::All),
        matching_rule_ids: optional_string_set(values, "matchingRuleIds")?,
        matching_client_ids: optional_string_set(values, "matchingClientIds")?,
        matching_categories: optional_enum_set::<ScanCategory>(values, "matchingCategories")?,
        matching_recommendations: optional_enum_set::<CleanupRecommendation>(
            values,
            "matchingRecommendations",
        )?,
        match_recently_modified: optional_bool(values, "matchRecentlyModified")?.unwrap_or(false),
    };

    let is_project_scope = project_scope.is_some();
    let now = FileTimestamp::now();
    let search_lookup = |id: &str| scan.search_index.get(id).map(String::as_str);
    let filtered = filter.apply_with_modification_date(
        &all,
        now,
        |item| {
            if is_project_scope {
                item.cleanup_snapshot.as_ref().and_then(|s| s.modified_at)
            } else if item.is_cleanable() {
                Some(item.modified_at)
            } else {
                None
            }
        },
        Some(&search_lookup),
    );

    Ok(ScopedItems {
        all,
        filtered,
        is_project_scope,
        is_project_space_scope,
    })
}

pub fn query_items(
    state: &mut ServerState,
    params: &Map<String, Value>,
    scan: &ScanSession,
    project: Option<ProjectScope>,
) -> Result<Value, RpcError> {
    let sort = optional_enum::<ScanItemSort>(params, "sort")?.unwrap_or(ScanItemSort::SizeDescending);
    let group_by = optional_enum::<ScanItemGroupBy>(params, "groupBy")?
        .unwrap_or(ScanItemGroupBy::Recommendation);
    let offset_raw = optional_i64(params, "offset")?.unwrap_or(0);
    let limit_raw = optional_i64(params, "limit")?.unwrap_or(200);
    if offset_raw < 0 || !(1..=200).contains(&limit_raw) {
        return Err(RpcError::invalid_params());
    }
    let offset = offset_raw as usize;
    let limit = limit_raw as usize;

    let cache_key = QueryCacheKey {
        scan_id: scan.id.clone(),
        report_revision: state.report_revision,
        project_id: project.as_ref().map(|p| p.project.id.clone()),
        project_client_id: project.as_ref().and_then(|p| p.client_id.clone()),
        scope: params.get("scope").cloned(),
        filter: params.get("filter").cloned(),
        sort,
        group_by,
    };

    let age_val = params
        .get("filter")
        .and_then(Value::as_object)
        .and_then(|f| f.get("age"));
    let cacheable = match age_val {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) if s == "all" => true,
        _ => false,
    };

    let resolved = if cacheable {
        if let Some(idx) = state.cached_queries.iter().position(|c| c.key == cache_key) {
            state.cached_queries.remove(idx)
        } else {
            build_cached_query(state, params, scan, project, cache_key, sort, group_by)?
        }
    } else {
        build_cached_query(state, params, scan, project, cache_key, sort, group_by)?
    };

    if cacheable {
        state.cached_queries.push(resolved.clone());
        if state.cached_queries.len() > 4 {
            state.cached_queries.remove(0);
        }
    }

    let selected_ids = &state.selected_ids;
    let fully_selected = ScanItemSelection::fully_selected_sections(
        &resolved.buckets.bulk_selectable,
        selected_ids,
    );
    let groups: Vec<Value> = resolved
        .buckets
        .sections
        .iter()
        .map(|section| {
            json!({
                "recommendation": wire::recommendation_str(section.recommendation),
                "itemCount": section.items.len(),
                "totalBytes": section.total_bytes,
                "allBulkSelected": fully_selected.contains(&section.recommendation),
            })
        })
        .collect();

    let project_groups_payload: Option<Vec<Value>> = resolved.project_buckets.as_ref().map(|pb| {
        pb.sections
            .iter()
            .map(|section| {
                let is_all_bulk_selected = section.bulk_selectable_count > 0
                    && section
                        .items
                        .iter()
                        .filter(|i| i.is_bulk_selectable())
                        .all(|i| selected_ids.contains(&i.id));
                let path = section.project.workspace_path();
                let is_protected_space = section.items.iter().any(|item| {
                    scan.report
                        .project_space_index
                        .project_for_item_id(&item.id)
                        .is_some_and(|space_id| {
                            *space_id != ProjectSpaceID::Unidentified
                                && scan
                                    .protected_project_spaces
                                    .contains_key(&space_id.wire_value())
                        })
                });
                let is_protected = path
                    .is_some_and(|p| scan.protected_paths.contains(p))
                    || is_protected_space;
                let selected_count = section
                    .items
                    .iter()
                    .filter(|i| selected_ids.contains(&i.id))
                    .count();
                let mut fields = Map::new();
                fields.insert("projectId".to_string(), json!(wire::project_id(&section.project)));
                fields.insert("name".to_string(), json!(section.project.name()));
                fields.insert("itemCount".to_string(), json!(section.items.len()));
                fields.insert("totalBytes".to_string(), json!(section.total_bytes));
                fields.insert(
                    "bulkSelectableCount".to_string(),
                    json!(section.bulk_selectable_count),
                );
                fields.insert(
                    "individualOnlyCount".to_string(),
                    json!(section.individual_only_count),
                );
                fields.insert("allBulkSelected".to_string(), json!(is_all_bulk_selected));
                fields.insert("selectedCount".to_string(), json!(selected_count));
                fields.insert("isProtected".to_string(), json!(is_protected));
                if let Some(p) = path {
                    fields.insert("workspacePath".to_string(), json!(p));
                }
                Value::Object(fields)
            })
            .collect()
    });

    let start = offset.min(resolved.ordered_items.len());
    let end = (start + limit).min(resolved.ordered_items.len());
    let rows: Vec<Value> = resolved.ordered_items[start..end]
        .iter()
        .map(|item| {
            let kind = if resolved.scoped.is_project_space_scope {
                scan.report.project_space_index.kind_for_item_id(&item.id)
            } else {
                None
            };
            let mut row = wire::item(item, selected_ids, kind);
            if resolved.scoped.is_project_scope {
                if let Some(obj) = row.as_object_mut() {
                    let artifacts: Vec<Value> = scan
                        .catalog
                        .artifacts_for(item)
                        .iter()
                        .filter_map(|a| scan.items_by_id.get(&a.id))
                        .map(|a| wire::item(a, selected_ids, None))
                        .collect();
                    obj.insert("artifacts".to_string(), Value::Array(artifacts));
                }
            }
            row
        })
        .collect();

    let mut reply = Map::new();
    reply.insert("reportRevision".to_string(), json!(state.report_revision));
    reply.insert("total".to_string(), json!(resolved.scoped.filtered.len()));
    reply.insert("groups".to_string(), Value::Array(groups));
    reply.insert("items".to_string(), Value::Array(rows));
    if let Some(pg) = project_groups_payload {
        reply.insert("projectGroups".to_string(), Value::Array(pg));
    }
    Ok(Value::Object(reply))
}

fn build_cached_query(
    state: &ServerState,
    params: &Map<String, Value>,
    scan: &ScanSession,
    project: Option<ProjectScope>,
    cache_key: QueryCacheKey,
    sort: ScanItemSort,
    group_by: ScanItemGroupBy,
) -> Result<CachedQuery, RpcError> {
    let scoped = scoped_items(state, params, scan, project)?;
    let items = if scoped.is_project_space_scope {
        scoped.filtered.clone()
    } else {
        sort.sort_items(&scoped.filtered)
    };
    let buckets = ScanItemBuckets::from_items(&items);
    let project_buckets = if !scoped.is_project_space_scope && group_by == ScanItemGroupBy::Project {
        Some(ScanItemProjectBuckets::from_items(&items, &scan.catalog))
    } else {
        None
    };
    let ordered_items: Vec<CleanableItem> = if scoped.is_project_space_scope {
        items
    } else if let Some(ref pb) = project_buckets {
        pb.sections.iter().flat_map(|s| s.items.clone()).collect()
    } else {
        buckets
            .sections
            .iter()
            .flat_map(|s| s.items.clone())
            .collect()
    };
    Ok(CachedQuery {
        key: cache_key,
        scoped,
        buckets,
        project_buckets,
        ordered_items,
    })
}

pub fn items_get(state: &ServerState, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let scan = required_session(state, params)?;
    let ids = required_ids(params, "ids")?;
    let mut items = Vec::with_capacity(ids.len());
    for id in ids {
        let item = required_item(&id, &scan)?;
        items.push(wire::item(&item, &state.selected_ids, None));
    }
    Ok(json!({ "items": items }))
}

pub fn items_resolve_path(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let scan = required_session(state, params)?;
    let item = required_item(required_string(params, "itemId")?, &scan)?;
    Ok(json!({ "path": PlatformPath::file_system_path(&item.path) }))
}

pub fn apply_selection(
    state: &mut ServerState,
    params: &Map<String, Value>,
    scan: &ScanSession,
) -> Result<Value, RpcError> {
    let op = required_string(params, "op")?;
    if op == "clearAll" {
        state.replace_selection(HashSet::new());
        return Ok(state.selection_result(scan));
    }

    let cached_scope = state
        .cached_queries
        .iter()
        .rev()
        .find(|entry| {
            entry.key.scan_id == scan.id
                && entry.key.report_revision == state.report_revision
                && entry.key.project_id.is_none()
                && entry.key.scope.as_ref() == params.get("scope")
                && entry.key.filter.as_ref() == params.get("filter")
        })
        .map(|entry| entry.scoped.clone());

    let scope = match cached_scope {
        Some(s) => s,
        None => scoped_items(state, params, scan, None)?,
    };

    if scope.is_project_space_scope {
        if op != "toggle" {
            return Err(RpcError::invalid_params());
        }
        let ids = required_ids(params, "itemIds")?;
        if ids.len() != 1 {
            return Err(RpcError::invalid_params());
        }
    }

    let mut next = state.selected_ids.clone();
    match op {
        "toggle" => {
            let mut visible_ids: HashSet<String> =
                scope.filtered.iter().map(|i| i.id.clone()).collect();
            if scope.is_project_scope {
                for item in &scope.filtered {
                    for art in scan.catalog.artifacts_for(item) {
                        visible_ids.insert(art.id.clone());
                    }
                }
            }
            let unique_ids: HashSet<String> = required_ids(params, "itemIds")?.into_iter().collect();
            for id in unique_ids {
                let item = required_item(&id, scan)?;
                if !visible_ids.contains(&id) {
                    return Err(RpcError::invalid_params());
                }
                match ScanItemSelection::toggle(&item, next.contains(&id)) {
                    SelectionToggle::Select => {
                        next.insert(id);
                    }
                    SelectionToggle::Deselect => {
                        next.remove(&id);
                    }
                    SelectionToggle::ConfirmRisk => return Err(RpcError::risk_confirmation()),
                    SelectionToggle::Blocked => {
                        return Err(RpcError::safety_blocked(
                            item.hard_protection_reason
                                .clone()
                                .unwrap_or_else(|| "Protected item".to_string()),
                            item.hard_protection_message.clone(),
                        ));
                    }
                }
            }
        }
        "selectRecommendedInScope" => {
            next = ScanItemSelection::selecting(
                &scope.all,
                &next,
                Some(CleanupRecommendation::Recommended),
            );
        }
        "selectSafeBuckets" => {
            let raw_categories = params
                .get("categories")
                .and_then(Value::as_array)
                .ok_or_else(RpcError::invalid_params)?;
            if raw_categories.len() > 16 {
                return Err(RpcError::invalid_params());
            }
            let mut categories = HashSet::new();
            for val in raw_categories {
                let raw = val.as_str().ok_or_else(RpcError::invalid_params)?;
                let cat = ScanCategory::from_wire(raw).ok_or_else(RpcError::invalid_params)?;
                categories.insert(cat);
            }
            next = ScanItemSelection::selecting_safe_buckets(&scope.all, &categories);
        }
        "selectSection" | "deselectSection" | "toggleSection" => {
            let recommendation = optional_enum::<CleanupRecommendation>(params, "recommendation")?
                .ok_or_else(RpcError::invalid_params)?;
            if !recommendation.is_cleanable() {
                return Err(RpcError::invalid_params());
            }
            let deselect = op == "deselectSection"
                || (op == "toggleSection"
                    && ScanItemSelection::fully_selected_sections(&scope.filtered, &next)
                        .contains(&recommendation));
            next = if deselect {
                ScanItemSelection::deselecting(&scope.filtered, &next, Some(recommendation))
            } else {
                ScanItemSelection::selecting(&scope.filtered, &next, Some(recommendation))
            };
        }
        "selectProjectGroup" | "deselectProjectGroup" | "toggleProjectGroup" => {
            let target_project_id = required_string(params, "projectId")?;
            let group_items: Vec<CleanableItem> = scope
                .filtered
                .iter()
                .filter(|item| {
                    wire::project_id(&scan.catalog.project_id_for(item)) == target_project_id
                })
                .cloned()
                .collect();
            let has_selection = group_items.iter().any(|i| next.contains(&i.id));
            let all_bulk_selected = group_items
                .iter()
                .filter(|i| i.is_bulk_selectable())
                .all(|i| next.contains(&i.id));
            let deselect = op == "deselectProjectGroup"
                || (op == "toggleProjectGroup" && has_selection && all_bulk_selected);
            next = if deselect {
                ScanItemSelection::deselecting(&group_items, &next, None)
            } else {
                ScanItemSelection::selecting(&group_items, &next, None)
            };
        }
        "selectAllVisible" => {
            next = ScanItemSelection::selecting(&scope.filtered, &next, None);
        }
        "invertVisible" => {
            next = ScanItemSelection::inverting(&scope.filtered, &next);
        }
        "clearVisible" => {
            next = ScanItemSelection::deselecting(&scope.filtered, &next, None);
        }
        _ => return Err(RpcError::invalid_params()),
    }

    state.replace_selection(next);
    Ok(state.selection_result(scan))
}

pub fn confirm_risk(state: &mut ServerState, params: &Map<String, Value>) -> Result<Value, RpcError> {
    let scan = required_session(state, params)?;
    let item = required_item(required_string(params, "itemId")?, &scan)?;
    if let Some(ref reason) = item.hard_protection_reason {
        return Err(RpcError::safety_blocked(
            reason.clone(),
            item.hard_protection_message.clone(),
        ));
    }
    if item.is_cleanable() {
        return Err(RpcError::invalid_params());
    }
    let mut next = state.selected_ids.clone();
    next.insert(item.id);
    state.replace_selection(next);
    Ok(state.selection_result(&scan))
}

pub fn make_preview(state: &mut ServerState, scan: &ScanSession) -> Result<Value, RpcError> {
    let summary = CleanupSelectionSummary::new(&state.selected_ids, &scan.items_by_id);
    if summary.items.is_empty() {
        return Err(RpcError::invalid_params());
    }
    let token = generate_uuid_v4();
    let preview = CleanupPreview {
        token: token.clone(),
        scan_id: scan.id.clone(),
        report_revision: state.report_revision,
        selection_revision: state.selection_revision,
        summary: summary.clone(),
    };
    state.preview = Some(preview);

    let items: Vec<Value> = summary
        .items
        .iter()
        .map(|i| wire::item(i, &state.selected_ids, None))
        .collect();
    Ok(json!({
        "confirmationToken": token,
        "totalBytes": summary.total_bytes,
        "hasNotRecommended": !summary.risk_items.is_empty(),
        "items": items,
    }))
}

pub fn execute_trash(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    reject_unknown_fields(
        params,
        &["scanId", "confirmationToken", "acknowledgedNotRecommendedRisk"],
    )?;
    let token = required_string(params, "confirmationToken")?;
    let acknowledged = optional_bool(params, "acknowledgedNotRecommendedRisk")?.unwrap_or(false);

    let (
        scan,
        preview,
        protected_paths,
        protected_project_spaces,
        excluded_items,
        platform,
        safety_guard,
        command_launcher,
        cleaner,
        project_protection,
        exclusions,
    ) = {
        let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        let scan = required_session(&state, params)?;
        let preview = match &state.preview {
            Some(p)
                if p.token == token
                    && p.scan_id == scan.id
                    && p.report_revision == state.report_revision
                    && p.selection_revision == state.selection_revision =>
            {
                p.clone()
            }
            _ => return Err(RpcError::invalid_confirmation()),
        };

        if !preview.summary.risk_items.is_empty() && !acknowledged {
            return Err(RpcError::risk_confirmation());
        }

        let protected_paths = state
            .project_protection
            .load()
            .map_err(|e| RpcError::from_storage_error(&e))?;
        let protected_project_spaces = state
            .project_protection
            .load_project_spaces()
            .map_err(|e| RpcError::from_storage_error(&e))?;
        let excluded_items = state
            .exclusions
            .load_checked()
            .map_err(|e| RpcError::from_storage_error(&e))?;

        let mut contains_excluded_item = false;
        if excluded_items != scan.excluded_items {
            let current = scan.raw_report.filtering_excluded_records(
                &excluded_items,
                Some(&scan.catalog),
                Some(state.platform.as_ref()),
            );
            let available_ids: HashSet<String> = current
                .all_displayed_items()
                .into_iter()
                .map(|i| i.id)
                .collect();
            contains_excluded_item = preview
                .summary
                .items
                .iter()
                .any(|i| !available_ids.contains(&i.id));
        }

        if protected_paths != scan.protected_paths
            || protected_project_spaces != scan.protected_project_spaces
            || contains_excluded_item
        {
            state.refresh_session(
                &scan,
                scan.raw_report.clone(),
                protected_paths,
                protected_project_spaces,
                excluded_items,
            );
            return Err(RpcError::invalid_confirmation());
        }

        state.preview = None;
        (
            scan,
            preview,
            protected_paths,
            protected_project_spaces,
            excluded_items,
            Arc::clone(&state.platform),
            state.safety_guard.clone(),
            Arc::clone(&state.command_launcher),
            Arc::clone(&state.cleaner),
            state.project_protection.clone(),
            state.exclusions.clone(),
        )
    };

    // Re-load protection & exclusions outside the server mutex for defense-in-depth inside TrashCleaner.
    let protection_load = (|| -> Result<_, aicleaner_core::storage::CoreStorageError> {
        let p: HashSet<String> = project_protection.load()?.into_iter().collect();
        let s: HashMap<String, HashSet<String>> = project_protection
            .load_project_spaces()?
            .into_iter()
            .map(|(k, v)| (k, v.into_iter().collect()))
            .collect();
        Ok(scan.catalog.protection(
            &p,
            &scan.raw_report.project_space_index,
            &s,
            Some(platform.as_ref()),
        ))
    })();
    let (project_protection_load_error, protection_matcher) = match protection_load {
        Ok(m) => (false, Some(m)),
        Err(_) => (true, None),
    };

    let exclusions_load = exclusions.load_checked().map(|records| {
        ExcludedItemMatcher::from_records(&records, Some(platform.paths_are_case_insensitive()))
    });
    let (excluded_load_error, excluded_matcher) = match exclusions_load {
        Ok(m) => (false, Some(m)),
        Err(_) => (true, None),
    };

    let platform_ref = platform.as_ref();
    let check_protection = |item: &CleanableItem| -> bool {
        protection_matcher
            .as_ref()
            .is_some_and(|m| m.blocks(item, Some(platform_ref)))
    };
    let check_workspace = |item: &CleanableItem| -> bool {
        scan.catalog
            .would_remove_workspace(item, Some(platform_ref))
    };
    let check_excluded = |path: &std::path::Path, is_dir: bool| -> bool {
        excluded_matcher
            .as_ref()
            .is_some_and(|m| m.blocks_cleanup(path, is_dir))
    };

    let worktree_hook = DefaultWorktreeCleanupHook::new(
        safety_guard,
        GitWorktreeService::new(Arc::clone(&platform), Some(command_launcher), None),
    );
    let result = cleaner.trash_with_options(
        &preview.summary.items,
        TrashOptions {
            allow_not_recommended_override: acknowledged,
            verify_project_selection: true,
            scanned_snapshots: Some(&scan.snapshots),
            project_protection_load_error,
            project_protection_blocks: Some(&check_protection),
            would_remove_workspace: Some(&check_workspace),
            excluded_load_error,
            excluded_blocks: Some(&check_excluded),
            sizing_override: None,
            worktree_hook: Some(&worktree_hook),
        },
    );

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    if !result.trashed_items.is_empty() {
        if let Some(active_scan) = state.session.clone() {
            if active_scan.id == scan.id {
                let next_report = active_scan
                    .raw_report
                    .removing_trashed_records(&result.trashed_items);
                state.refresh_session(
                    &active_scan,
                    next_report,
                    protected_paths,
                    protected_project_spaces,
                    excluded_items,
                );
            }
        }
    }

    let mut reply = Map::new();
    reply.insert("result".to_string(), wire::cleanup(&result));
    reply.insert("reportRevision".to_string(), json!(state.report_revision));
    append_history(&state, &result, CleanupOperationKind::Cleanup, &mut reply);
    Ok(Value::Object(reply))
}

pub fn append_history(
    state: &ServerState,
    result: &aicleaner_core::models::CleanupResult,
    kind: CleanupOperationKind,
    reply: &mut Map<String, Value>,
) {
    match state.history.record(result, None, Some(kind)) {
        Ok(Some(record)) => {
            if let Ok(val) = serde_json::to_value(record) {
                reply.insert("historyRecord".to_string(), val);
            }
        }
        Ok(None) => {}
        Err(err) => {
            reply.insert(
                "historyError".to_string(),
                RpcError::from_storage_error(&err).to_json(),
            );
        }
    }
}
