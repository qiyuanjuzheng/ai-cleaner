use std::collections::{BTreeSet, HashMap, HashSet};

use serde_json::{json, Map, Value};

use aicleaner_core::models::{CleanableItem, ScanCategory};
use aicleaner_core::platform::{FileKind, FileTimestamp, PlatformPath};
use aicleaner_core::scan::{
    ProjectSpaceID, ProjectSpaceKind, ProjectSpaceSummary, SessionProject,
    StartupDiskCapacityReader,
};
use aicleaner_core::storage::{
    AppearanceMode, ExcludedItemMatcher, ExcludedItemRecord, LanguagePreference, RepoRootError,
    SettingsPatch, ThemeId,
};

use crate::error::RpcError;
use crate::handlers_scan::{query_items, required_item, required_session};
use crate::params::{
    directory_path, optional_bool, optional_string, reject_unknown_fields, required_string,
    required_uuid,
};
use crate::state::{ProjectScope, ScanSession, ServerState};
use crate::wire;

// MARK: - History

pub fn history_list(state: &ServerState) -> Result<Value, RpcError> {
    let records = state
        .history
        .load_checked()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let val = serde_json::to_value(&records).map_err(|_| RpcError::internal_error())?;
    Ok(json!({ "records": val }))
}

pub fn history_delete(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let id = required_uuid(params, "id")?;
    let _ = state
        .history
        .delete(&id)
        .map_err(|e| RpcError::from_storage_error(&e))?;
    Ok(json!({}))
}

pub fn history_clear(state: &ServerState) -> Result<Value, RpcError> {
    state
        .history
        .clear_all()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    Ok(json!({}))
}

// MARK: - Exclusions

pub fn list_exclusions(state: &ServerState) -> Result<Value, RpcError> {
    let records = state
        .exclusions
        .load_checked()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let mut statuses = Map::new();
    for record in &records {
        let exists = record.is_project == Some(true)
            || state.platform.identity(&record.path()).is_ok();
        statuses
            .entry(record.id.clone())
            .or_insert(Value::Bool(exists));
    }
    let val = serde_json::to_value(&records).map_err(|_| RpcError::internal_error())?;
    Ok(json!({ "records": val, "statuses": Value::Object(statuses) }))
}

pub fn exclude_item(
    state: &mut ServerState,
    params: &Map<String, Value>,
    scan: &ScanSession,
) -> Result<Value, RpcError> {
    let id = required_string(params, "itemId")?;
    let item = required_item(id, scan)?;
    let protected_paths = state
        .project_protection
        .load()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let protected_project_spaces = state
        .project_protection
        .load_project_spaces()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let record = ExcludedItemRecord::from_item(&item, FileTimestamp::now());
    let records = state
        .exclusions
        .add(record.clone())
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let ci = state.platform.paths_are_case_insensitive();
    let canonical = ExcludedItemMatcher::canonical_match_path(&record.normalized_path);
    let key = PlatformPath::comparison_key(&canonical, ci);
    let saved = records
        .iter()
        .find(|candidate| {
            if candidate.is_project == Some(true) {
                return false;
            }
            let cand_path = ExcludedItemMatcher::canonical_match_path(&candidate.normalized_path);
            PlatformPath::comparison_key(&cand_path, ci) == key
        })
        .cloned()
        .unwrap_or(record);

    state.refresh_session(
        scan,
        scan.raw_report.clone(),
        protected_paths,
        protected_project_spaces,
        records,
    );
    let saved_val = serde_json::to_value(&saved).map_err(|_| RpcError::internal_error())?;
    Ok(json!({
        "record": saved_val,
        "reportRevision": state.report_revision,
    }))
}

pub fn exclude_project(
    state: &mut ServerState,
    params: &Map<String, Value>,
    scan: &ScanSession,
) -> Result<Value, RpcError> {
    reject_unknown_fields(params, &["scanId", "projectId", "clientId"])?;
    let project = required_project(required_string(params, "projectId")?, scan)?;
    let client_id = required_string(params, "clientId")?;
    let path = project
        .id
        .workspace_path()
        .ok_or_else(RpcError::invalid_params)?;
    let representative = project
        .sessions
        .iter()
        .find(|s| s.client_id == client_id)
        .ok_or_else(RpcError::invalid_params)?;

    let protected_paths = state
        .project_protection
        .load()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let protected_project_spaces = state
        .project_protection
        .load_project_spaces()
        .map_err(|e| RpcError::from_storage_error(&e))?;

    let record = ExcludedItemRecord::new(
        path,
        project.id.name(),
        client_id,
        representative.client_name.clone(),
        ScanCategory::Sessions,
        true,
        FileTimestamp::now(),
        None,
        Some(true),
    );
    let records = state
        .exclusions
        .add(record.clone())
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let saved = records
        .iter()
        .find(|r| {
            r.is_project == Some(true) && r.client_id == client_id && r.normalized_path == path
        })
        .cloned()
        .unwrap_or(record);

    let next = state.refresh_session(
        scan,
        scan.raw_report.clone(),
        protected_paths,
        protected_project_spaces,
        records,
    );
    let saved_val = serde_json::to_value(&saved).map_err(|_| RpcError::internal_error())?;
    Ok(json!({
        "record": saved_val,
        "reportRevision": state.report_revision,
        "selection": state.selection_result(&next),
    }))
}

pub fn restore_exclusions(
    state: &mut ServerState,
    id: Option<String>,
) -> Result<Value, RpcError> {
    let previous = state
        .exclusions
        .load_checked()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let remaining: Vec<ExcludedItemRecord> = match id {
        Some(ref target) => previous
            .iter()
            .filter(|r| !r.id.eq_ignore_ascii_case(target))
            .cloned()
            .collect(),
        None => Vec::new(),
    };
    if remaining.len() == previous.len() {
        return Ok(json!({}));
    }
    let paths = state
        .project_protection
        .load()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let protected_project_spaces = state
        .project_protection
        .load_project_spaces()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    state
        .exclusions
        .save(&remaining)
        .map_err(|e| RpcError::from_storage_error(&e))?;
    if let Some(scan) = state.session.clone() {
        state.refresh_session(
            &scan,
            scan.raw_report.clone(),
            paths,
            protected_project_spaces,
            remaining,
        );
    }
    Ok(json!({}))
}

// MARK: - Projects & Project Spaces

pub fn project_sessions(scope: &ProjectScope, scan: &ScanSession) -> Vec<CleanableItem> {
    scope
        .project
        .sessions
        .iter()
        .filter(|item| {
            scope
                .client_id
                .as_deref()
                .is_none_or(|cid| item.client_id == cid)
        })
        .filter_map(|item| scan.items_by_id.get(&item.id).cloned())
        .collect()
}

pub fn required_project(id: &str, scan: &ScanSession) -> Result<SessionProject, RpcError> {
    scan.catalog
        .projects
        .iter()
        .find(|p| wire::project_id(&p.id) == id)
        .cloned()
        .ok_or_else(RpcError::invalid_params)
}

pub fn list_projects(
    params: &Map<String, Value>,
    scan: &ScanSession,
) -> Result<Value, RpcError> {
    let client_id = optional_string(params, "clientId")?;
    let include_all = optional_bool(params, "includeAllClients")?.unwrap_or(false);
    let mut projects = Vec::new();
    for project in &scan.catalog.projects {
        if let Some(cid) = client_id {
            if !project.sessions.iter().any(|s| s.client_id == cid) {
                continue;
            }
        }
        let path = project.id.workspace_path();
        let is_protected = path.is_some_and(|p| scan.protected_paths.contains(p));
        let scope = ProjectScope {
            project: project.clone(),
            client_id: if include_all && path.is_some() {
                None
            } else {
                client_id.map(str::to_string)
            },
        };
        let sessions = project_sessions(&scope, scan);
        if sessions.is_empty() && !is_protected {
            continue;
        }
        let size_bytes: i64 = sessions.iter().map(|s| s.size_bytes).sum();
        let mut fields = Map::new();
        fields.insert("projectId".to_string(), json!(wire::project_id(&project.id)));
        fields.insert("name".to_string(), json!(project.id.name()));
        fields.insert("sessionCount".to_string(), json!(sessions.len()));
        fields.insert("sizeBytes".to_string(), json!(size_bytes));
        fields.insert("isProtected".to_string(), json!(is_protected));
        if let Some(p) = path {
            fields.insert("workspacePath".to_string(), json!(p));
        }
        projects.push(Value::Object(fields));
    }
    Ok(json!({ "projects": projects }))
}

pub fn projects_sessions(
    state: &mut ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let scan = required_session(state, params)?;
    let project = required_project(required_string(params, "projectId")?, &scan)?;
    let client_id = optional_string(params, "clientId")?.map(str::to_string);
    let scope = ProjectScope { project, client_id };
    query_items(state, params, &scan, Some(scope))
}

pub fn set_project_protection(
    state: &mut ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let scan = state.session.clone().ok_or_else(RpcError::scan_not_found)?;
    let project = required_project(required_string(params, "projectId")?, &scan)?;
    let path = project
        .id
        .workspace_path()
        .ok_or_else(RpcError::invalid_params)?;
    let enabled = optional_bool(params, "enabled")?.ok_or_else(RpcError::invalid_params)?;

    let mut paths = state
        .project_protection
        .load()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let protected_project_spaces = state
        .project_protection
        .load_project_spaces()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let original = paths.clone();
    if enabled {
        paths.insert(path.to_string());
    } else {
        paths.remove(path);
    }

    if paths != scan.protected_paths
        || protected_project_spaces != scan.protected_project_spaces
        || paths != original
    {
        let records = state
            .exclusions
            .load_checked()
            .map_err(|e| RpcError::from_storage_error(&e))?;
        if paths != original {
            state
                .project_protection
                .save(&paths)
                .map_err(|e| RpcError::from_storage_error(&e))?;
        }
        state.refresh_session(
            &scan,
            scan.raw_report.clone(),
            paths,
            protected_project_spaces,
            records,
        );
    }
    Ok(json!({ "isProtected": enabled }))
}

pub fn list_project_spaces(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    reject_unknown_fields(params, &["scanId"])?;
    let scan = required_session(state, params)?;
    let index = &scan.report.project_space_index;
    let displayed = scan.report.all_displayed_items();
    let mut summaries = index.summaries(&displayed, Some(state.platform.as_ref()));
    let existing_ids: HashSet<_> = summaries.iter().map(|s| s.id.clone()).collect();

    let mut wire_ids: Vec<&String> = scan.protected_project_spaces.keys().collect();
    wire_ids.sort();
    for wire_id in wire_ids {
        let Some(project) = index.project_for_wire_value(wire_id) else {
            continue;
        };
        if *project == ProjectSpaceID::Unidentified || existing_ids.contains(project) {
            continue;
        }
        let meta = index.metadata(project);
        summaries.push(ProjectSpaceSummary {
            id: project.clone(),
            name: meta
                .map(|m| m.name.clone())
                .unwrap_or_else(|| project.display_name()),
            display_path: meta
                .and_then(|m| m.display_path.clone())
                .or_else(|| project.display_path()),
            identified_bytes: 0,
            recommended_bytes: 0,
            space_kind: ProjectSpaceKind::Workspace,
            client_ids: Vec::new(),
            item_count: 0,
            session_count: 0,
            task_workspace_count: 0,
            worktree_count: 0,
        });
    }

    let protected_spaces_hm: HashMap<String, HashSet<String>> = scan
        .protected_project_spaces
        .iter()
        .map(|(k, v)| (k.clone(), v.iter().cloned().collect()))
        .collect();

    let payload: Vec<Value> = summaries
        .into_iter()
        .map(|summary| {
            let members = index.items(&summary.id, &displayed, Some(state.platform.as_ref()));
            let protection = index.protection_state(
                &summary.id,
                &members,
                &scan.legacy_protection,
                &protected_spaces_hm,
                Some(state.platform.as_ref()),
            );
            let is_project_protected = summary.id != ProjectSpaceID::Unidentified
                && scan
                    .protected_project_spaces
                    .contains_key(&summary.id.wire_value());
            let mut fields = Map::new();
            fields.insert("projectId".to_string(), json!(summary.id.wire_value()));
            fields.insert("name".to_string(), json!(summary.name));
            fields.insert(
                "identifiedBytes".to_string(),
                json!(summary.identified_bytes),
            );
            fields.insert(
                "recommendedBytes".to_string(),
                json!(summary.recommended_bytes),
            );
            fields.insert(
                "protection".to_string(),
                serde_json::to_value(protection).unwrap_or(json!("none")),
            );
            fields.insert(
                "isProjectProtected".to_string(),
                json!(is_project_protected),
            );
            fields.insert(
                "spaceKind".to_string(),
                serde_json::to_value(summary.space_kind).unwrap_or(json!("regular")),
            );
            fields.insert("clientIds".to_string(), json!(summary.client_ids));
            fields.insert("itemCount".to_string(), json!(summary.item_count));
            fields.insert("sessionCount".to_string(), json!(summary.session_count));
            fields.insert(
                "taskWorkspaceCount".to_string(),
                json!(summary.task_workspace_count),
            );
            fields.insert("worktreeCount".to_string(), json!(summary.worktree_count));
            if let Some(path) = summary.display_path {
                fields.insert("workspacePath".to_string(), json!(path));
            }
            Value::Object(fields)
        })
        .collect();
    Ok(json!({ "projects": payload }))
}

pub fn set_project_space_protection(
    state: &mut ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    reject_unknown_fields(params, &["scanId", "projectId", "enabled"])?;
    let scan = required_session(state, params)?;
    let raw_id = required_string(params, "projectId")?;
    let enabled = optional_bool(params, "enabled")?.ok_or_else(RpcError::invalid_params)?;
    let index = &scan.report.project_space_index;
    let project = index
        .project_for_wire_value(raw_id)
        .ok_or_else(RpcError::invalid_params)?;
    if *project == ProjectSpaceID::Unidentified {
        return Err(RpcError::invalid_params());
    }

    let protected_paths = state
        .project_protection
        .load()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let mut spaces = state
        .project_protection
        .load_project_spaces()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let original = spaces.clone();

    if enabled {
        let mut trusted_paths: BTreeSet<String> = index
            .metadata(project)
            .map(|m| m.checkout_paths.iter().cloned().collect())
            .unwrap_or_default();
        if let Some(display_path) = index
            .metadata(project)
            .and_then(|m| m.display_path.clone())
            .or_else(|| project.display_path())
        {
            trusted_paths.insert(display_path);
        }
        let valid_paths: BTreeSet<String> = trusted_paths
            .into_iter()
            .filter(|p| PlatformPath::is_absolute(p) && !p.contains('\0'))
            .collect();
        if valid_paths.is_empty() {
            return Err(RpcError::invalid_params());
        }
        spaces.insert(project.wire_value(), valid_paths);
    } else {
        spaces.remove(&project.wire_value());
    }

    if spaces != original {
        state
            .project_protection
            .save_project_spaces(&spaces)
            .map_err(|e| RpcError::from_storage_error(&e))?;
    }

    let excluded_items = state
        .exclusions
        .load_checked()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let refreshed = state.refresh_session(
        &scan,
        scan.raw_report.clone(),
        protected_paths,
        spaces,
        excluded_items,
    );
    Ok(json!({
        "reportRevision": state.report_revision,
        "selection": state.selection_result(&refreshed),
    }))
}

// MARK: - Repo Roots

pub fn list_repo_roots(state: &ServerState) -> Result<Value, RpcError> {
    let roots = state
        .repo_roots
        .load_checked()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let mut statuses = Map::new();
    for root in &roots {
        let exists = matches!(
            state.platform.identity(&root.path_buf()),
            Ok(id) if id.kind == FileKind::Directory
        );
        statuses
            .entry(root.id.clone())
            .or_insert(Value::Bool(exists));
    }
    let val = serde_json::to_value(&roots).map_err(|_| RpcError::internal_error())?;
    Ok(json!({ "roots": val, "statuses": Value::Object(statuses) }))
}

pub fn validate_repo_root(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if params.len() != 1 || !params.contains_key("path") {
        return Err(RpcError::invalid_params());
    }
    let path = directory_path(params, state.platform.platform())?;
    let decision = state.repo_roots.validate(&path);
    if let Some(reason) = decision.block_reason() {
        let mut payload = Map::new();
        payload.insert("allowed".to_string(), json!(false));
        payload.insert("reason".to_string(), json!(reason));
        if let Some(localized) = decision.localized_reason() {
            payload.insert("reasonMessage".to_string(), wire::localized_message(localized));
        }
        return Ok(Value::Object(payload));
    }
    Ok(json!({ "allowed": true }))
}

pub fn add_repo_root(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if !params.contains_key("path")
        || !params
            .keys()
            .all(|k| k == "path" || k == "displayName")
    {
        return Err(RpcError::invalid_params());
    }
    let path = directory_path(params, state.platform.platform())?;
    let title = optional_string(params, "displayName")?;
    match state.repo_roots.add(&path, title) {
        Ok(added) => {
            let val = serde_json::to_value(&added).map_err(|_| RpcError::internal_error())?;
            Ok(json!({ "root": val }))
        }
        Err(RepoRootError::ProtectedPath { reason, localized }) => {
            Err(RpcError::safety_blocked(reason, localized))
        }
        Err(RepoRootError::Storage(err)) => Err(RpcError::from_storage_error(&err)),
        Err(err) => Err(RpcError::invalid_path(
            Some(err.to_string()),
            err.localized_message(),
        )),
    }
}

pub fn remove_repo_root(
    state: &ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if params.len() != 1 || !params.contains_key("id") {
        return Err(RpcError::invalid_params());
    }
    let id = required_uuid(params, "id")?;
    let remaining = state
        .repo_roots
        .remove(&id)
        .map_err(|e| RpcError::from_storage_error(&e))?;
    let val = serde_json::to_value(&remaining).map_err(|_| RpcError::internal_error())?;
    Ok(json!({ "roots": val }))
}

// MARK: - Settings & Disk Capacity

pub fn settings_get(state: &ServerState) -> Result<Value, RpcError> {
    let settings = state
        .settings
        .load()
        .map_err(|e| RpcError::from_storage_error(&e))?;
    serde_json::to_value(&settings).map_err(|_| RpcError::internal_error())
}

pub fn settings_set(state: &ServerState, params: &Map<String, Value>) -> Result<Value, RpcError> {
    reject_unknown_fields(
        params,
        &["appearanceMode", "themeId", "seasonalPromptYear", "language"],
    )?;
    let mut mode: Option<AppearanceMode> = None;
    let mut theme: Option<ThemeId> = None;
    let mut year: Option<i32> = None;
    let mut language: Option<LanguagePreference> = None;

    if let Some(val) = params.get("appearanceMode") {
        mode = Some(match val.as_str() {
            Some("light") => AppearanceMode::Light,
            Some("dark") => AppearanceMode::Dark,
            Some("system") => AppearanceMode::System,
            _ => return Err(RpcError::invalid_params()),
        });
    }
    if let Some(val) = params.get("themeId") {
        theme = Some(match val.as_str() {
            Some("default") => ThemeId::Default,
            Some("kiroween") => ThemeId::Kiroween,
            _ => return Err(RpcError::invalid_params()),
        });
    }
    if let Some(val) = params.get("seasonalPromptYear") {
        let decoded = val.as_i64().ok_or_else(RpcError::invalid_params)?;
        if !(2000..=9999).contains(&decoded) {
            return Err(RpcError::invalid_params());
        }
        year = Some(decoded as i32);
    }
    if let Some(val) = params.get("language") {
        language = Some(match val.as_str() {
            Some("system") => LanguagePreference::System,
            Some("zh-CN") => LanguagePreference::ZhCn,
            Some("en") => LanguagePreference::En,
            Some("ja") => LanguagePreference::Ja,
            _ => return Err(RpcError::invalid_params()),
        });
    }

    if mode.is_none() && theme.is_none() && year.is_none() && language.is_none() {
        return Err(RpcError::invalid_params());
    }

    let updated = state
        .settings
        .update(SettingsPatch {
            appearance_mode: mode,
            theme_id: theme,
            seasonal_prompt_year: year,
            language,
            disabled_built_in_client_ids: None,
        })
        .map_err(|e| RpcError::from_storage_error(&e))?;
    serde_json::to_value(&updated).map_err(|_| RpcError::internal_error())
}

pub fn disk_capacity(state: &ServerState) -> Value {
    let reader = StartupDiskCapacityReader::for_platform(state.platform.clone());
    match reader.read() {
        Some(cap) => json!({
            "total": cap.total_bytes,
            "available": cap.available_bytes,
        }),
        None => json!({
            "total": Value::Null,
            "available": Value::Null,
        }),
    }
}
