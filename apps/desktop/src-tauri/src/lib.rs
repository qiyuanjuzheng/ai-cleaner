pub mod menu;
pub mod plugins;
pub mod reveal;
pub mod sidecar;
#[cfg(feature = "updater")]
mod updater;

use std::sync::Arc;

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

#[tauri::command]
async fn core_request(
    state: tauri::State<'_, HostState>,
    method: String,
    params: Option<Value>,
) -> Result<Value, RpcErrorPayload> {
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

/// 打开核心数据（扫描/项目分组 DTO）携带的工作区目录（AICL-69）。
/// 与 reveal_scan_item 同一信任模型：路径来自核心，宿主仅校验绝对路径与空字节。
#[tauri::command]
async fn reveal_workspace_path(path: String) -> Result<(), InvokeError> {
    let safe_path = validate_existing_path_from_core(&path)?;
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

pub fn run() {
    run_with_extensions(tauri::Builder::default(), tauri::generate_context!(), &[]);
}

/// Boots the shared host with a distribution's Tauri context and exact `pro.*` RPC names.
/// Add distribution-specific behavior through builder plugins. The host owns setup and IPC handlers.
pub fn run_with_extensions(
    builder: tauri::Builder<tauri::Wry>,
    mut context: tauri::Context<tauri::Wry>,
    extension_methods: &'static [&'static str],
) {
    normalize_window_configs_for_platform(
        &mut context.config_mut().app.windows,
        cfg!(target_os = "macos"),
    );

    let sidecar = Arc::new(SidecarManager::new(None).with_extension_methods(extension_methods));
    let sidecar_for_exit = Arc::clone(&sidecar);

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
}
