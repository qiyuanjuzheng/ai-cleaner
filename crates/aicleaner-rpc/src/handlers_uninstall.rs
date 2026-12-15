use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

use aicleaner_core::storage::CleanupOperationKind;
use aicleaner_core::uninstall::UninstallError;
use aicleaner_core::utilities::generate_uuid_v4;

use crate::error::RpcError;
use crate::handlers_scan::append_history;
use crate::params::{optional_bool, reject_unknown_fields, required_string};
use crate::state::{ServerState, UninstallPreview};
use crate::wire;

pub fn preview_uninstall(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    reject_unknown_fields(
        params,
        &["clientId", "includeUserData", "includeCredentials"],
    )?;
    let client_id = required_string(params, "clientId")?;
    let include_user_data = optional_bool(params, "includeUserData")?.unwrap_or(false);
    let include_credentials = optional_bool(params, "includeCredentials")?.unwrap_or(false);

    let planner = {
        let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        state.uninstall_planner.clone()
    };

    let plan = match planner.plan(
        client_id,
        include_user_data,
        include_credentials,
        &|| false,
    ) {
        Ok(plan) => plan,
        Err(UninstallError::UnknownClient(_)) => return Err(RpcError::invalid_params()),
    };

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    let token = if plan.is_executable() {
        let issued = generate_uuid_v4();
        state.uninstall_preview = Some(UninstallPreview {
            token: issued.clone(),
            plan: plan.clone(),
        });
        Some(issued)
    } else {
        state.uninstall_preview = None;
        None
    };

    Ok(json!({
        "confirmationToken": token.map(Value::String).unwrap_or(Value::Null),
        "plan": wire::uninstall_plan(&plan),
    }))
}

pub fn execute_uninstall(
    state_arc: &Arc<Mutex<ServerState>>,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    reject_unknown_fields(params, &["confirmationToken", "acknowledgedDataLoss"])?;
    let token = required_string(params, "confirmationToken")?;
    let acknowledged = optional_bool(params, "acknowledgedDataLoss")?.unwrap_or(false);

    let (current, executor) = {
        let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        let current = match &state.uninstall_preview {
            Some(prev) if prev.token == token => prev.clone(),
            _ => return Err(RpcError::invalid_confirmation()),
        };
        if current.plan.include_credentials && !acknowledged {
            return Err(RpcError::risk_confirmation());
        }
        state.uninstall_preview = None;
        (current, state.uninstall_executor.clone())
    };

    let result = executor.execute(&current.plan, &|| false);
    let cleanup_result = result.as_cleanup_result();

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    if !cleanup_result.trashed_items.is_empty() {
        if let Some(scan) = state.session.clone() {
            let protected_paths = state
                .project_protection
                .load()
                .unwrap_or_else(|_| scan.protected_paths.clone());
            let protected_project_spaces = state
                .project_protection
                .load_project_spaces()
                .unwrap_or_else(|_| scan.protected_project_spaces.clone());
            let excluded_items = state
                .exclusions
                .load_checked()
                .unwrap_or_else(|_| scan.excluded_items.clone());
            let next_report = scan
                .raw_report
                .removing_trashed_records(&cleanup_result.trashed_items);
            state.refresh_session(
                &scan,
                next_report,
                protected_paths,
                protected_project_spaces,
                excluded_items,
            );
        }
    }

    let mut reply = Map::new();
    reply.insert("result".to_string(), wire::uninstall_result(&result));
    reply.insert("reportRevision".to_string(), json!(state.report_revision));
    append_history(
        &state,
        &cleanup_result,
        CleanupOperationKind::Uninstall,
        &mut reply,
    );
    Ok(Value::Object(reply))
}
