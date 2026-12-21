use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

use aicleaner_core::rules::{AIClientProfile, BuiltInClientRules};
use aicleaner_core::scan::ScanEngine;
use aicleaner_core::storage::ClientPackValidation;
use aicleaner_core::uninstall::{
    InstallRuleCatalog, PackageManagerRunner, SystemRunningProcessLister, UninstallPlanner,
};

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

pub fn reload_plugin_catalog_locked(state_arc: &Arc<Mutex<ServerState>>) -> Value {
    let (
        platform,
        safety_guard,
        command_launcher,
        settings,
        plugin_loader,
        project_protection,
        using_default_scanner,
        using_default_uninstall_planner,
    ) = {
        let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        (
            Arc::clone(&state.platform),
            state.scanner.safety_guard().clone(),
            Arc::clone(&state.command_launcher),
            state.settings.clone(),
            state.plugin_loader.clone(),
            state.project_protection.clone(),
            state.using_default_scanner,
            state.using_default_uninstall_planner,
        )
    };

    let disabled_built_in_ids: HashSet<String> = settings
        .load()
        .map(|s| s.disabled_built_in_client_ids.into_iter().collect())
        .unwrap_or_default();
    let built_in_profiles = BuiltInClientRules::profiles_for(platform.as_ref(), Some(&safety_guard));
    let built_in_install_specs = InstallRuleCatalog::specs(platform.as_ref());
    let catalog = plugin_loader.load_and_merge(&built_in_profiles, &built_in_install_specs);

    let active_scan_profiles: Vec<AIClientProfile> = catalog
        .merged_profiles
        .iter()
        .filter(|p| !disabled_built_in_ids.contains(&p.id))
        .cloned()
        .collect();

    let built_in_client_states: Vec<BuiltInClientState> = built_in_profiles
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

    let next_scanner = if using_default_scanner {
        let mut engine = ScanEngine::new(
            Arc::clone(&platform),
            Some(platform.home_directory()),
            Some(active_scan_profiles),
            Some(safety_guard.clone()),
        );
        engine.session_activity_guards = built_in_session_activity_guards(&platform);
        Some(Arc::new(engine))
    } else {
        None
    };

    let next_planner = if using_default_uninstall_planner {
        let pm_runner = PackageManagerRunner::new(
            Arc::clone(&platform),
            Some(Arc::clone(&command_launcher)),
            None,
        );
        let process_lister = Arc::new(SystemRunningProcessLister::new(
            platform.platform(),
            Some(command_launcher),
        ));
        Some(UninstallPlanner::new(
            Arc::clone(&platform),
            Some(safety_guard),
            Some(catalog.merged_profiles),
            Some(catalog.merged_install_specs.clone()),
            Some(pm_runner),
            Some(process_lister),
            Some(project_protection),
        ))
    } else {
        None
    };

    let mut state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
    state.plugin_snapshots = catalog.snapshots;
    state.merged_install_specs = catalog.merged_install_specs;
    state.built_in_client_states = built_in_client_states;
    if let Some(scanner) = next_scanner {
        state.scanner = scanner;
    }
    if let Some(planner) = next_planner {
        state.uninstall_planner = planner;
    }
    state.uninstall_preview = None;
    state.clear_inventory_state();
    plugins_list_payload(&state)
}

pub fn set_plugin_enabled(
    state_arc: &Arc<Mutex<ServerState>>,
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

    enum TargetKind {
        Plugin(aicleaner_core::storage::ClientPackStore),
        BuiltIn(aicleaner_core::storage::SettingsStore),
    }

    let target = {
        let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
        if state.plugin_snapshots.iter().any(|p| p.id == id) {
            TargetKind::Plugin(state.plugin_store.clone())
        } else if state
            .built_in_client_states
            .iter()
            .any(|s| s.profile.id == id)
        {
            TargetKind::BuiltIn(state.settings.clone())
        } else {
            return Err(RpcError::invalid_params());
        }
    };

    match target {
        TargetKind::Plugin(plugin_store) => {
            plugin_store
                .set_enabled(id, enabled)
                .map_err(|e| RpcError::from_storage_error(&e))?;
            let _ = reload_plugin_catalog_locked(state_arc);
            let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
            let updated = state
                .plugin_snapshots
                .iter()
                .find(|p| p.id == id)
                .ok_or_else(RpcError::invalid_params)?;
            Ok(json!({ "plugin": wire::plugin(updated) }))
        }
        TargetKind::BuiltIn(settings) => {
            settings
                .set_built_in_client_enabled(id, enabled)
                .map_err(|e| RpcError::from_storage_error(&e))?;
            let _ = reload_plugin_catalog_locked(state_arc);
            let state = state_arc.lock().unwrap_or_else(|e| e.into_inner());
            let updated = state
                .built_in_client_states
                .iter()
                .find(|s| s.profile.id == id)
                .ok_or_else(RpcError::invalid_params)?;
            let home = state.platform.home_directory();
            Ok(json!({
                "builtInClient": wire::built_in_client_pack(
                    &updated.profile,
                    updated.enabled,
                    updated.has_uninstall,
                    &home,
                )
            }))
        }
    }
}
