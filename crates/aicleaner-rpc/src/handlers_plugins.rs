use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Map, Value};

use aicleaner_core::rules::{AIClientProfile, BuiltInClientRules};
use aicleaner_core::scan::ScanEngine;
use aicleaner_core::storage::ClientPackValidation;
use aicleaner_core::uninstall::{InstallRuleCatalog, UninstallPlanner};

use crate::error::RpcError;
use crate::params::required_string;
use crate::state::{built_in_session_activity_guards, BuiltInClientState, ServerState};
use crate::wire;

pub fn plugins_list_payload(state: &ServerState) -> Value {
    let home = state.platform.home_directory();
    let plugins: Vec<Value> = state.plugin_snapshots.iter().map(wire::plugin).collect();
    let built_in_clients: Vec<Value> = state
        .built_in_client_states
        .iter()
        .map(|entry| {
            wire::built_in_client_pack(&entry.profile, entry.enabled, entry.has_uninstall, &home)
        })
        .collect();
    json!({
        "plugins": plugins,
        "builtInClients": built_in_clients,
    })
}

pub fn reload_plugin_catalog(state: &mut ServerState) {
    let safety_guard = state.scanner.safety_guard().clone();
    let disabled_built_in_ids: HashSet<String> = state
        .settings
        .load()
        .map(|s| s.disabled_built_in_client_ids.into_iter().collect())
        .unwrap_or_default();
    let built_in_profiles =
        BuiltInClientRules::profiles_for(state.platform.as_ref(), Some(&safety_guard));
    let built_in_install_specs = InstallRuleCatalog::specs(state.platform.as_ref());
    let catalog = state
        .plugin_loader
        .load_and_merge(&built_in_profiles, &built_in_install_specs);

    let active_scan_profiles: Vec<AIClientProfile> = catalog
        .merged_profiles
        .iter()
        .filter(|p| !disabled_built_in_ids.contains(&p.id))
        .cloned()
        .collect();

    state.plugin_snapshots = catalog.snapshots;
    state.merged_install_specs = catalog.merged_install_specs.clone();
    state.built_in_client_states = built_in_profiles
        .into_iter()
        .map(|profile| {
            let enabled = !disabled_built_in_ids.contains(&profile.id);
            let has_uninstall = built_in_install_specs.contains_key(&profile.id);
            BuiltInClientState {
                profile,
                enabled,
                has_uninstall,
            }
        })
        .collect();

    if state.using_default_scanner {
        let mut engine = ScanEngine::new(
            Arc::clone(&state.platform),
            Some(state.platform.home_directory()),
            Some(active_scan_profiles),
            Some(safety_guard.clone()),
        );
        engine.session_activity_guards = built_in_session_activity_guards(&state.platform);
        state.scanner = Arc::new(engine);
    }

    state.uninstall_planner = UninstallPlanner::new(
        Arc::clone(&state.platform),
        Some(safety_guard),
        Some(catalog.merged_profiles),
        Some(catalog.merged_install_specs),
        None,
        None,
        Some(state.project_protection.clone()),
    );
    state.uninstall_preview = None;
    state.clear_inventory_state();
}

pub fn set_plugin_enabled(
    state: &mut ServerState,
    params: &Map<String, Value>,
) -> Result<Value, RpcError> {
    if params.len() != 2 || !params.contains_key("id") || !params.contains_key("enabled") {
        return Err(RpcError::invalid_params());
    }
    let id = required_string(params, "id")?;
    let enabled = params
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(RpcError::invalid_params)?;
    if !ClientPackValidation::is_valid_plugin_id(id) {
        return Err(RpcError::invalid_params());
    }

    if state.plugin_snapshots.iter().any(|p| p.id == id) {
        state
            .plugin_store
            .set_enabled(id, enabled)
            .map_err(|e| RpcError::from_storage_error(&e))?;
        reload_plugin_catalog(state);
        let updated = state
            .plugin_snapshots
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(RpcError::invalid_params)?;
        return Ok(json!({ "plugin": wire::plugin(updated) }));
    }

    if state
        .built_in_client_states
        .iter()
        .any(|s| s.profile.id == id)
    {
        state
            .settings
            .set_built_in_client_enabled(id, enabled)
            .map_err(|e| RpcError::from_storage_error(&e))?;
        reload_plugin_catalog(state);
        let updated = state
            .built_in_client_states
            .iter()
            .find(|s| s.profile.id == id)
            .ok_or_else(RpcError::invalid_params)?;
        let home = state.platform.home_directory();
        return Ok(json!({
            "builtInClient": wire::built_in_client_pack(
                &updated.profile,
                updated.enabled,
                updated.has_uninstall,
                &home,
            )
        }));
    }

    Err(RpcError::invalid_params())
}
