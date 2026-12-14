use serde_json::{json, Map, Value};

use aicleaner_core::storage::CleanupOperationKind;
use aicleaner_core::uninstall::UninstallError;
use aicleaner_core::utilities::generate_uuid_v4;

use crate::error::RpcError;
use crate::handlers_scan::append_history;
use crate::params::{optional_bool, required_string};
use crate::state::{ServerState, UninstallPreview};
use crate::wire;

pub fn preview_uninstall(
    state: &mut ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let client_id = required_string(params, "clientId")?;
    let include_user_data = optional_bool(params, "includeUserData")?.unwrap_or(false);
    let include_credentials = optional_bool(params, "includeCredentials")?.unwrap_or(false);

    let plan = match state.uninstall_planner.plan(
        client_id,
        include_user_data,
        include_credentials,
        &|| false,
    ) {
        Ok(plan) => plan,
        Err(UninstallError::UnknownClient(_)) => return Err(RpcError::invalid_params()),
    };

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
    state: &mut ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    let token = required_string(params, "confirmationToken")?;
    let current = match &state.uninstall_preview {
        Some(prev) if prev.token == token => prev.clone(),
        _ => return Err(RpcError::invalid_confirmation()),
    };
    let acknowledged = optional_bool(params, "acknowledgedDataLoss")?.unwrap_or(false);
    if current.plan.include_credentials && !acknowledged {
        return Err(RpcError::risk_confirmation());
    }

    state.uninstall_preview = None;
    let result = state.uninstall_executor.execute(&current.plan, &|| false);
    let cleanup_result = result.as_cleanup_result();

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
        state,
        &cleanup_result,
        CleanupOperationKind::Uninstall,
        &mut reply,
    );
    Ok(Value::Object(reply))
}
