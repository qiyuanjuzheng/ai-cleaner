pub mod menu;
pub mod plugins;
pub mod reveal;
pub mod sidecar;
#[cfg(feature = "updater")]
mod updater;

use std::collections::BTreeMap;
use std::sync::Arc;

use aicleaner_rpc::ExtensionHandler;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{ipc::InvokeError, Emitter, Manager, RunEvent};

use crate::menu::AppLocale;
use crate::sidecar::{
    host_platform_name, validate_existing_path_from_core, RpcErrorPayload, SidecarManager,
};

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct HostError {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    pub message: String,
}

impl HostError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            params: None,
            message: message.into(),
        }
    }

    pub fn with_params(code: &'static str, params: Value, message: impl Into<String>) -> Self {
        Self {
            code,
            params: Some(params),
            message: message.into(),
        }
    }
}

struct HostState {
    sidecar: Arc<SidecarManager>,
}

/// Path-resolution RPCs are host-internal (ADR 0001 §6.4): only Rust reveal commands
/// may invoke them directly, never the untrusted WebView via `core_request`.
pub const HOST_ONLY_METHODS: &[&str] = &[
    "items.resolvePath",
    "inventory.resolvePath",
    "devCache.resolvePath",
];

pub fn is_host_only_method(method: &str) -> bool {
    HOST_ONLY_METHODS.contains(&method)
}

#[tauri::command]
async fn core_request(
    state: tauri::State<'_, HostState>,
    method: String,
    params: Option<Value>,
) -> Result<Value, RpcErrorPayload> {
    if is_host_only_method(&method) {
        return Err(RpcErrorPayload {
            code: -32601,
            message: format!("Host-only RPC method refused from WebView: {method}"),
            data: Some(json!({
                "name": "METHOD_NOT_ALLOWED",
                "localizedMessage": {
                    "key": "host.sidecar.methodNotAllowed",
                    "params": { "method": method }
                }
            })),
        });
    }
    state
        .sidecar
        .request(&method, params.unwrap_or_else(|| json!({})))
        .await
}

async fn reveal_resolved_path(
    sidecar: &SidecarManager,
    method: &str,
    params: Value,
) -> Result<(), InvokeError> {
    let resolved = sidecar.request(method, params).await?;
    let raw_path = resolved
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            HostError::new("host.reveal.missingResolvedPath", "核心服务未返回有效路径")
        })?;
    let safe_path = validate_existing_path_from_core(raw_path)?;
    reveal::reveal_in_file_manager(&safe_path)?;
    Ok(())
}

fn normalize_workspace_compare_key(path: &std::path::Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut normalized = canonical.to_string_lossy().replace('\\', "/");
    if let Some(rest) = normalized.strip_prefix("//?/UNC/") {
        normalized = format!("//{rest}");
    } else if let Some(rest) = normalized.strip_prefix("//?/") {
        normalized = rest.to_string();
    }
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    #[cfg(windows)]
    {
        normalized = normalized.to_lowercase();
    }
    normalized
}

fn workspace_paths_match(candidate: &std::path::Path, core_path: &str) -> bool {
    if core_path.is_empty() || core_path.contains('\0') {
        return false;
    }
    let core = std::path::Path::new(core_path);
    if !core.is_absolute() {
        return false;
    }
    normalize_workspace_compare_key(candidate) == normalize_workspace_compare_key(core)
}

const RPC_SCAN_NOT_FOUND_CODE: i64 = -32001;

fn projects_response_contains(resp: &Value, candidate: &std::path::Path) -> bool {
    resp.get("projects")
        .and_then(Value::as_array)
        .map(|projects| {
            projects.iter().any(|project| {
                project
                    .get("workspacePath")
                    .and_then(Value::as_str)
                    .map(|wp| workspace_paths_match(candidate, wp))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

fn project_spaces_response_contains(resp: &Value, candidate: &std::path::Path) -> bool {
    resp.get("projects")
        .and_then(Value::as_array)
        .map(|spaces| {
            spaces.iter().any(|space| {
                let primary_matches = space
                    .get("primaryPath")
                    .and_then(Value::as_str)
                    .map(|p| workspace_paths_match(candidate, p))
                    .unwrap_or(false);
                let any_workspace_matches = space
                    .get("workspacePaths")
                    .and_then(Value::as_array)
                    .map(|paths| {
                        paths
                            .iter()
                            .filter_map(Value::as_str)
                            .any(|p| workspace_paths_match(candidate, p))
                    })
                    .unwrap_or(false);
                primary_matches || any_workspace_matches
            })
        })
        .unwrap_or(false)
}

fn repo_roots_response_contains(resp: &Value, candidate: &std::path::Path) -> bool {
    resp.get("roots")
        .and_then(Value::as_array)
        .map(|roots| {
            roots.iter().any(|root| {
                root.get("path")
                    .and_then(Value::as_str)
                    .map(|p| workspace_paths_match(candidate, p))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

async fn is_core_known_workspace_path(
    sidecar: &SidecarManager,
    candidate: &std::path::Path,
) -> Result<bool, InvokeError> {
    let mut first_transport_error: Option<RpcErrorPayload> = None;

    if let Some(scan_id) = sidecar.latest_scan_id() {
        let (projects_res, spaces_res, roots_res) = tokio::join!(
            sidecar.request(
                "projects.list",
                json!({ "scanId": scan_id, "includeAllClients": true }),
            ),
            sidecar.request("projectSpace.list", json!({ "scanId": scan_id })),
            sidecar.request("repoRoots.list", json!({})),
        );

        match projects_res {
            Ok(resp) if projects_response_contains(&resp, candidate) => return Ok(true),
            Ok(_) => {}
            Err(err) if err.code != RPC_SCAN_NOT_FOUND_CODE => {
                first_transport_error.get_or_insert(err);
            }
            Err(_) => {}
        }
        match spaces_res {
            Ok(resp) if project_spaces_response_contains(&resp, candidate) => return Ok(true),
            Ok(_) => {}
            Err(err) if err.code != RPC_SCAN_NOT_FOUND_CODE => {
                first_transport_error.get_or_insert(err);
            }
            Err(_) => {}
        }
        match roots_res {
            Ok(resp) if repo_roots_response_contains(&resp, candidate) => return Ok(true),
            Ok(_) => {}
            Err(err) => {
                first_transport_error.get_or_insert(err);
            }
        }
    } else {
        match sidecar.request("repoRoots.list", json!({})).await {
            Ok(resp) if repo_roots_response_contains(&resp, candidate) => return Ok(true),
            Ok(_) => {}
            Err(err) => {
                first_transport_error = Some(err);
            }
        }
    }

    if let Some(err) = first_transport_error {
        return Err(err.into());
    }

    Ok(false)
}

/// 打开核心数据（扫描/项目分组 DTO 或仓库根目录）携带的工作区目录（AICL-69）。
/// 宿主先向核心复核该路径确属当前扫描工作区或已配置仓库根目录，拒绝前端传入任意路径。
#[tauri::command]
async fn reveal_workspace_path(
    state: tauri::State<'_, HostState>,
    path: String,
) -> Result<(), InvokeError> {
    let safe_path = validate_existing_path_from_core(&path)?;
    if !is_core_known_workspace_path(&state.sidecar, &safe_path).await? {
        return Err(HostError::new(
            "host.reveal.untrustedWorkspacePath",
            "仅允许打开核心扫描工作区或已配置仓库根目录",
        )
        .into());
    }
    reveal::reveal_in_file_manager(&safe_path)?;
    Ok(())
}

#[tauri::command]
async fn reveal_scan_item(
    state: tauri::State<'_, HostState>,
    scan_id: String,
    item_id: String,
) -> Result<(), InvokeError> {
    reveal_resolved_path(
        &state.sidecar,
        "items.resolvePath",
        json!({ "scanId": scan_id, "itemId": item_id }),
    )
    .await
}

#[tauri::command]
async fn reveal_inventory_item(
    state: tauri::State<'_, HostState>,
    entry_id: String,
) -> Result<(), InvokeError> {
    reveal_resolved_path(
        &state.sidecar,
        "inventory.resolvePath",
        json!({ "entryId": entry_id }),
    )
    .await
}

#[tauri::command]
async fn reveal_dev_cache_item(
    state: tauri::State<'_, HostState>,
    snapshot_id: String,
    item_id: String,
) -> Result<(), InvokeError> {
    reveal_resolved_path(
        &state.sidecar,
        "devCache.resolvePath",
        json!({ "snapshotID": snapshot_id, "itemID": item_id }),
    )
    .await
}

#[tauri::command]
async fn reveal_excluded_item(
    state: tauri::State<'_, HostState>,
    record_id: String,
) -> Result<(), InvokeError> {
    let listed = state
        .sidecar
        .request("excluded.list", json!({}))
        .await?;
    let records = listed
        .get("records")
        .and_then(Value::as_array)
        .ok_or_else(|| HostError::new("host.reveal.excludedListUnreadable", "无法读取已排除列表"))?;
    let target = records
        .iter()
        .find(|rec| {
            rec.get("id")
                .and_then(Value::as_str)
                .map(|id| id.eq_ignore_ascii_case(&record_id))
                .unwrap_or(false)
        })
        .and_then(|rec| rec.get("normalizedPath"))
        .and_then(Value::as_str)
        .ok_or_else(|| HostError::new("host.reveal.excludedNotFound", "未找到对应的已排除记录"))?;
    let safe_path = validate_existing_path_from_core(target)?;
    reveal::reveal_in_file_manager(&safe_path)?;
    Ok(())
}

/// Parses the scheme sent by the frontend. Only "light" and "dark" are accepted.
fn parse_window_scheme(scheme: &str) -> Result<tauri::Theme, String> {
    match scheme {
        "light" => Ok(tauri::Theme::Light),
        "dark" => Ok(tauri::Theme::Dark),
        other => Err(format!("无效的窗口配色: {other}")),
    }
}

/// Pins the native window appearance so the macOS vibrancy material matches the app theme.
#[tauri::command]
fn set_window_scheme<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    scheme: String,
) -> Result<(), String> {
    let theme = parse_window_scheme(&scheme)?;
    for window in app.webview_windows().values() {
        window.set_theme(Some(theme)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn uses_native_app_menu(platform: &str) -> bool {
    platform != "windows"
}

fn normalize_window_configs_for_platform(
    windows: &mut [tauri::utils::config::WindowConfig],
    is_macos: bool,
) {
    if !is_macos {
        for window in windows {
            window.transparent = false;
        }
    }
}

/// Rebuilds the native OS application menu immediately to match the active frontend locale.
#[tauri::command]
fn set_app_locale<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    locale: String,
) -> Result<(), HostError> {
    let parsed = AppLocale::parse(&locale).map_err(|detail| {
        HostError::with_params(
            "host.locale.invalid",
            json!({ "locale": locale }),
            detail,
        )
    })?;
    if !uses_native_app_menu(host_platform_name()) {
        return Ok(());
    }
    let menu_error = |e: tauri::Error| {
        HostError::with_params(
            "host.locale.menuRebuildFailed",
            json!({ "detail": e.to_string() }),
            format!("无法更新应用菜单：{e}"),
        )
    };
    let app_menu = menu::build_app_menu(&app, parsed).map_err(menu_error)?;
    app.set_menu(app_menu).map_err(menu_error)?;
    Ok(())
}

#[tauri::command]
fn host_platform() -> &'static str {
    host_platform_name()
}

#[tauri::command]
fn host_app_version<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> String {
    app.package_info().version.to_string()
}

pub fn run() {
    run_with_in_process_extensions(
        tauri::Builder::default(),
        tauri::generate_context!(),
        &[],
        BTreeMap::new(),
    );
}

/// Boots the shared host with a distribution's Tauri context and exact `pro.*` RPC names.
/// Add distribution-specific behavior through builder plugins. The host owns setup and IPC handlers.
pub fn run_with_extensions(
    builder: tauri::Builder<tauri::Wry>,
    context: tauri::Context<tauri::Wry>,
    extension_methods: &'static [&'static str],
) {
    run_with_in_process_extensions(builder, context, extension_methods, BTreeMap::new());
}

/// Boots the shared host with in-process `pro.*` RPC handlers mounted directly onto the embedded
/// `aicleaner-rpc` server alongside optional method whitelist names.
pub fn run_with_in_process_extensions(
    builder: tauri::Builder<tauri::Wry>,
    mut context: tauri::Context<tauri::Wry>,
    extension_methods: &'static [&'static str],
    extension_handlers: BTreeMap<String, ExtensionHandler>,
) {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    normalize_window_configs_for_platform(
        &mut context.config_mut().app.windows,
        cfg!(target_os = "macos"),
    );

    let sidecar = Arc::new(
        SidecarManager::new(None)
            .with_extension_methods(extension_methods)
            .with_extension_handlers(extension_handlers),
    );
    let sidecar_for_exit = Arc::clone(&sidecar);

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    let builder = builder.plugin(tauri_plugin_dialog::init());
    #[cfg(feature = "updater")]
    let builder = {
        let builder = builder.manage(updater::PendingUpdate::default());
        if updater::is_plugin_configured(context.config()) {
            builder.plugin(tauri_plugin_updater::Builder::new().build())
        } else {
            builder
        }
    };

    let app = builder
        .manage(HostState {
            sidecar: Arc::clone(&sidecar),
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            sidecar.set_notification_sink(Arc::new(move |payload| {
                let _ = handle.emit("core://notification", payload);
            }));

            if uses_native_app_menu(host_platform_name()) {
                let app_menu = menu::build_app_menu(app.handle(), AppLocale::from_system_env())?;
                app.set_menu(app_menu)?;
                app.on_menu_event(|app_handle, event| {
                    menu::handle_menu_event(app_handle, event.id().as_ref());
                });
            }

            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                use tauri::window::{Effect, EffectState, EffectsBuilder};
                let _ = window.set_effects(
                    EffectsBuilder::new()
                        .effect(Effect::Sidebar)
                        .state(EffectState::FollowsWindowActiveState)
                        .build(),
                );
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            core_request,
            reveal_scan_item,
            reveal_workspace_path,
            reveal_inventory_item,
            reveal_dev_cache_item,
            reveal_excluded_item,
            host_platform,
            host_app_version,
            set_window_scheme,
            set_app_locale,
            #[cfg(feature = "updater")]
            updater::check_for_updates,
            #[cfg(feature = "updater")]
            updater::install_update,
            #[cfg(feature = "updater")]
            updater::open_releases_page,
            plugins::plugins_fetch_registry,
            plugins::plugins_install_from_registry,
            plugins::plugins_import_local,
            plugins::plugins_remove
        ])
        .build(context)
        .expect("error while building AI Cleaner Tauri application");

    app.run(move |_handle, event| {
        if let RunEvent::Exit = event {
            sidecar_for_exit.shutdown_blocking();
        }
    });
}

#[cfg(test)]
mod window_scheme_tests {
    use super::{
        normalize_window_configs_for_platform, parse_window_scheme, uses_native_app_menu, HostError,
    };
    use serde_json::json;

    #[test]
    fn accepts_only_light_and_dark() {
        assert_eq!(parse_window_scheme("light"), Ok(tauri::Theme::Light));
        assert_eq!(parse_window_scheme("dark"), Ok(tauri::Theme::Dark));
        for bad in ["", "Dark", "system", "auto"] {
            assert!(parse_window_scheme(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn omits_native_app_menu_on_windows_only() {
        assert!(!uses_native_app_menu("windows"));
        assert!(uses_native_app_menu("macos"));
        assert!(uses_native_app_menu("linux"));
    }

    #[test]
    fn keeps_transparent_window_only_on_macos() {
        let mut config: tauri::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        assert!(config.app.windows.iter().all(|w| w.transparent));

        normalize_window_configs_for_platform(&mut config.app.windows, true);
        assert!(config.app.windows.iter().all(|w| w.transparent));

        normalize_window_configs_for_platform(&mut config.app.windows, false);
        assert!(config.app.windows.iter().all(|w| !w.transparent));
    }

    #[test]
    fn serializes_structured_host_error() {
        let err = HostError::with_params(
            "host.updater.checkFailed",
            json!({ "detail": "timeout" }),
            "检查更新失败：timeout",
        );
        let value = serde_json::to_value(&err).unwrap();
        assert_eq!(value["code"], "host.updater.checkFailed");
        assert_eq!(value["params"]["detail"], "timeout");
        assert_eq!(value["message"], "检查更新失败：timeout");
    }

    #[test]
    fn blocks_host_only_resolve_path_methods_from_webview() {
        assert!(super::is_host_only_method("items.resolvePath"));
        assert!(super::is_host_only_method("inventory.resolvePath"));
        assert!(super::is_host_only_method("devCache.resolvePath"));
        assert!(!super::is_host_only_method("items.query"));
        assert!(!super::is_host_only_method("scan.start"));
    }

    #[test]
    fn workspace_path_matcher_rejects_unmatched_or_relative_paths() {
        let tmp = std::env::temp_dir();
        let tmp_str = tmp.to_string_lossy().to_string();
        assert!(super::workspace_paths_match(&tmp, &tmp_str));
        assert!(!super::workspace_paths_match(&tmp, "relative/path"));
        assert!(!super::workspace_paths_match(&tmp, "/nonexistent/other/workspace"));
    }
}
