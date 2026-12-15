pub mod error;
mod handlers_dev_cache;
mod handlers_inventory;
mod handlers_plugins;
mod handlers_scan;
mod handlers_stores;
mod handlers_uninstall;
pub mod multica_guard;
mod params;
pub mod state;
pub mod stdio;
pub mod wire;

use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use aicleaner_core::platform::{HostPlatformAdapter, PlatformAdapter, PlatformKind, SandboxPlatformAdapter};
use aicleaner_core::safety::TrashCleaner;
use aicleaner_core::scan::ScanPerforming;
use aicleaner_core::CORE_VERSION;

pub use error::RpcError;
use params::{optional_string, reject_unknown_fields, required_string, required_uuid, validate_query_objects};
use state::ServerState;

pub const PROTOCOL_VERSION: &str = "1.0";

/// Default idle timeout matching Swift `SidecarRuntime` (10 minutes).
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(600);

/// Heavy methods detached onto worker threads by `aicleaner-sidecar` so `core.ping`,
/// `scan.cancel`, and `core.shutdown` are never head-of-line blocked (1:1 with Swift `SidecarServer`).
pub const DETACHED_METHODS: &[&str] = &[
    "clients.list",
    "trash.execute",
    "uninstall.preview",
    "uninstall.execute",
    "plugins.setEnabled",
    "plugins.reload",
    "inventory.list",
    "inventory.preview",
    "inventory.execute",
    "devCache.scan",
    "devCache.preview",
    "devCache.execute",
];

pub const CAPABILITIES: &[&str] = &[
    "scan",
    "scan.progress",
    "items",
    "selection",
    "trash",
    "uninstall",
    "repoRoots",
    "worktrees",
    "history",
    "excluded",
    "projects",
    "settings",
    "plugins",
    "inventory",
    "devCache",
];

/// Thread-safe emitter for JSON-RPC responses and server-initiated notifications.
pub type EmitFn = Arc<dyn Fn(Value) + Send + Sync>;

/// Optional build-time `pro.*` extension method handler.
pub type ExtensionHandler =
    Arc<dyn Fn(&Map<String, Value>, PlatformKind) -> Result<Value, RpcError> + Send + Sync>;

pub(crate) type PostEmitAction = Box<dyn FnOnce() + Send>;

/// Stateful JSON-RPC 2.0 protocol server (`protocolVersion: "1.0"`).
///
/// Transport-agnostic: wrapped by `aicleaner-sidecar` (NDJSON stdio) during Phases 0–5
/// and embedded directly in `apps/desktop/src-tauri` in Phase 6.
pub struct RpcServer {
    state: Arc<Mutex<ServerState>>,
    extensions: BTreeMap<String, ExtensionHandler>,
    emit: EmitFn,
}

impl RpcServer {
    /// Creates a server bound to a specific `PlatformKind` (for tests or lightweight invocations).
    pub fn new(platform_kind: PlatformKind, emit: EmitFn) -> Self {
        Self::with_extensions(platform_kind, BTreeMap::new(), emit)
    }

    pub fn with_extensions(
        platform_kind: PlatformKind,
        extensions: BTreeMap<String, ExtensionHandler>,
        emit: EmitFn,
    ) -> Self {
        let host = HostPlatformAdapter::new();
        let platform: Arc<dyn PlatformAdapter> = if host.platform() == platform_kind {
            Arc::new(host)
        } else {
            let mut sb = SandboxPlatformAdapter::new(host.home_directory()).with_platform(platform_kind);
            sb.custom_user_data_directory = Some(host.user_data_directory());
            Arc::new(sb)
        };
        Self::with_platform_and_extensions(platform, extensions, emit)
    }

    pub fn with_platform(platform: Arc<dyn PlatformAdapter>, emit: EmitFn) -> Self {
        Self::with_platform_and_extensions(platform, BTreeMap::new(), emit)
    }

    pub fn with_platform_and_extensions(
        platform: Arc<dyn PlatformAdapter>,
        extensions: BTreeMap<String, ExtensionHandler>,
        emit: EmitFn,
    ) -> Self {
        Self::with_components(platform, None, None, extensions, emit)
    }

    /// Full dependency-injection constructor for unit/integration tests and custom host wiring.
    pub fn with_components(
        platform: Arc<dyn PlatformAdapter>,
        custom_scanner: Option<Arc<dyn ScanPerforming>>,
        custom_cleaner: Option<Arc<TrashCleaner>>,
        extensions: BTreeMap<String, ExtensionHandler>,
        emit: EmitFn,
    ) -> Self {
        let filtered_exts = extensions
            .into_iter()
            .filter(|(k, _)| k.starts_with("pro.") && k.len() > 4 && !k.contains('*'))
            .collect();
        let state = ServerState::new(platform, custom_scanner, custom_cleaner);
        Self {
            state: Arc::new(Mutex::new(state)),
            extensions: filtered_exts,
            emit,
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, ServerState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Returns `true` when `method` is a heavy RPC method eligible for detached worker execution.
    pub fn is_detached_method(method: &str) -> bool {
        DETACHED_METHODS.contains(&method)
    }

    /// Inspects an incoming NDJSON line and returns `true` when it is a single JSON-RPC 2.0
    /// request invoking one of [`DETACHED_METHODS`]. Batches stay ordered on the main loop.
    pub fn should_detach_line(line: &str) -> bool {
        let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(line) else {
            return false;
        };
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return false;
        }
        obj.get("method")
            .and_then(Value::as_str)
            .is_some_and(Self::is_detached_method)
    }

    /// Marks the start of an in-flight detached request so the idle watchdog does not fire.
    pub fn begin_in_flight(&self) {
        let mut state = self.lock_state();
        state.in_flight_count = state.in_flight_count.saturating_add(1);
        state.last_request_at = Instant::now();
    }

    /// Marks the completion of an in-flight detached request.
    pub fn end_in_flight(&self) {
        let mut state = self.lock_state();
        state.in_flight_count = state.in_flight_count.saturating_sub(1);
        state.last_request_at = Instant::now();
    }

    /// Returns `true` when the server has no active scan, no in-flight requests, no cached
    /// session/snapshots, and has been quiet for at least [`IDLE_TIMEOUT`].
    pub fn is_idle(&self, now: Instant) -> bool {
        self.is_idle_with_timeout(now, IDLE_TIMEOUT)
    }

    /// Like [`Self::is_idle`] with an explicit timeout duration.
    pub fn is_idle_with_timeout(&self, now: Instant, idle_timeout: Duration) -> bool {
        self.lock_state().is_idle(now, idle_timeout)
    }

    /// Waits for any background scan thread to finish (cancelling it first if requested).
    pub fn shutdown(&self, cancel_active: bool) {
        let handle = {
            let mut state = self.lock_state();
            if cancel_active {
                state.cancel_active_scan();
            }
            state.scan_thread.take()
        };
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }

    /// Processes a single NDJSON line. Returns `false` after `core.shutdown` has been answered.
    pub fn receive_line(&mut self, line: &str) -> bool {
        self.handle_line(line)
    }

    /// Concurrent-safe (`&self`) equivalent of [`Self::receive_line`].
    pub fn handle_line(&self, line: &str) -> bool {
        let payload: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                self.lock_state().last_request_at = Instant::now();
                (self.emit)(error_envelope(Value::Null, &RpcError::parse_error()));
                return true;
            }
        };
        self.handle_payload(payload)
    }

    pub fn receive_payload(&mut self, payload: Value) -> bool {
        self.handle_payload(payload)
    }

    pub fn handle_payload(&self, payload: Value) -> bool {
        self.lock_state().last_request_at = Instant::now();
        let mut post_actions: Vec<PostEmitAction> = Vec::new();
        match payload {
            Value::Array(batch) => {
                if batch.is_empty() {
                    (self.emit)(error_envelope(Value::Null, &RpcError::invalid_request()));
                    return true;
                }
                let mut replies = Vec::with_capacity(batch.len());
                for item in batch {
                    if let Some(reply) = self.handle_single(item, &mut post_actions) {
                        replies.push(reply);
                    }
                }
                if !replies.is_empty() {
                    (self.emit)(Value::Array(replies));
                }
            }
            other => {
                if let Some(reply) = self.handle_single(other, &mut post_actions) {
                    (self.emit)(reply);
                }
            }
        }

        for action in post_actions {
            action();
        }

        let should_shutdown = self.lock_state().should_shutdown;
        if should_shutdown {
            self.shutdown(true);
        }
        !should_shutdown
    }

    fn handle_single(
        &self,
        payload: Value,
        post_actions: &mut Vec<PostEmitAction>,
    ) -> Option<Value> {
        let obj = match payload.as_object() {
            Some(map) => map,
            None => return Some(error_envelope(Value::Null, &RpcError::invalid_request())),
        };

        let is_v2 = obj.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
        let method = match obj.get("method").and_then(Value::as_str) {
            Some(m) if is_v2 => m,
            _ => return Some(error_envelope(Value::Null, &RpcError::invalid_request())),
        };

        let id = match obj.get("id") {
            None => None,
            Some(v) if is_valid_request_id(v) => Some(v.clone()),
            Some(_) => return Some(error_envelope(Value::Null, &RpcError::invalid_request())),
        };

        let already_shutting_down = self.lock_state().should_shutdown;
        if already_shutting_down {
            return id.map(|req_id| error_envelope(req_id, &RpcError::invalid_request()));
        }

        let empty_params = Map::new();
        let params = match obj.get("params") {
            None => &empty_params,
            Some(Value::Object(map)) => map,
            Some(_) => {
                return id.map(|req_id| error_envelope(req_id, &RpcError::invalid_params()));
            }
        };

        let outcome = match catch_unwind(AssertUnwindSafe(|| {
            self.route(method, params, post_actions)
        })) {
            Ok(res) => res,
            Err(_) => {
                eprintln!("aicleaner-core: handler panic while serving method `{method}`");
                Err(RpcError::internal_error())
            }
        };

        match outcome {
            Ok(result) => id.map(|req_id| result_envelope(req_id, result)),
            Err(err) => id.map(|req_id| error_envelope(req_id, &err)),
        }
    }

    fn route(
        &self,
        method: &str,
        params: &Map<String, Value>,
        post_actions: &mut Vec<PostEmitAction>,
    ) -> Result<Value, RpcError> {
        if method == "core.handshake" {
            reject_unknown_fields(params, &["protocolVersion", "clientVersion", "locale"])?;
            optional_string(params, "clientVersion")?;
            optional_string(params, "locale")?;
            let version = required_string(params, "protocolVersion")?;
            if !is_supported_protocol_version(version) {
                return Err(RpcError::version_mismatch());
            }
            let mut state = self.lock_state();
            state.handshaken = true;
            return Ok(json!({
                "protocolVersion": PROTOCOL_VERSION,
                "coreVersion": CORE_VERSION,
                "platform": state.platform.platform().as_str(),
                "capabilities": CAPABILITIES,
            }));
        }

        {
            let state = self.lock_state();
            if !state.handshaken {
                return Err(RpcError::version_mismatch());
            }
        }

        // Methods that perform blocking filesystem/subprocess work manage `self.state`
        // locking internally and release the mutex during I/O so `core.ping`, `scan.cancel`,
        // and `core.shutdown` are never head-of-line blocked.
        match method {
            "scan.start" => return handlers_scan::start_scan(&self.state, &self.emit, post_actions),
            "clients.list" => return handlers_scan::clients_list(&self.state, params),
            "trash.execute" => return handlers_scan::execute_trash(&self.state, params),
            "uninstall.preview" => return handlers_uninstall::preview_uninstall(&self.state, params),
            "uninstall.execute" => return handlers_uninstall::execute_uninstall(&self.state, params),
            "plugins.setEnabled" => return handlers_plugins::set_plugin_enabled(&self.state, params),
            "plugins.reload" => {
                if !params.is_empty() {
                    return Err(RpcError::invalid_params());
                }
                return Ok(handlers_plugins::reload_plugin_catalog_locked(&self.state));
            }
            "devCache.scan" => return handlers_dev_cache::scan_dev_caches(&self.state, params),
            "devCache.preview" => {
                return handlers_dev_cache::preview_dev_cache_cleanup(&self.state, params)
            }
            "devCache.execute" => {
                return handlers_dev_cache::execute_dev_cache_cleanup(&self.state, params)
            }
            "inventory.list" => return handlers_inventory::list_inventory(&self.state, params),
            "inventory.preview" => {
                return handlers_inventory::preview_inventory_cleanup(&self.state, params)
            }
            "inventory.execute" => {
                return handlers_inventory::execute_inventory_cleanup(&self.state, params)
            }
            _ => {}
        }

        let mut state = self.lock_state();
        match method {
            "core.ping" => Ok(json!({})),
            "core.shutdown" => {
                state.should_shutdown = true;
                state.cancel_active_scan();
                Ok(json!({}))
            }
            "scan.cancel" => handlers_scan::cancel_scan(&mut state, params),
            "report.summary" => handlers_scan::report_summary(&state, params),
            "items.query" => {
                reject_unknown_fields(
                    params,
                    &["scanId", "scope", "filter", "sort", "groupBy", "offset", "limit"],
                )?;
                validate_query_objects(params)?;
                let scan = handlers_scan::required_session(&state, params)?;
                handlers_scan::query_items(&mut state, params, &scan, None)
            }
            "items.get" => handlers_scan::items_get(&state, params),
            "items.resolvePath" => handlers_scan::items_resolve_path(&state, params),
            "selection.apply" => {
                reject_unknown_fields(
                    params,
                    &[
                        "scanId",
                        "op",
                        "scope",
                        "filter",
                        "itemIds",
                        "recommendation",
                        "projectId",
                        "categories",
                    ],
                )?;
                validate_query_objects(params)?;
                let scan = handlers_scan::required_session(&state, params)?;
                handlers_scan::apply_selection(&mut state, params, &scan)
            }
            "selection.confirmRisk" => handlers_scan::confirm_risk(&mut state, params),
            "trash.preview" => {
                let scan = handlers_scan::required_session(&state, params)?;
                handlers_scan::make_preview(&mut state, &scan)
            }
            "history.list" => handlers_stores::history_list(&state),
            "history.delete" => handlers_stores::history_delete(&state, params),
            "history.clear" => handlers_stores::history_clear(&state),
            "excluded.list" => handlers_stores::list_exclusions(&state),
            "excluded.add" => {
                let scan = handlers_scan::required_session(&state, params)?;
                handlers_stores::exclude_item(&mut state, params, &scan)
            }
            "excluded.addProject" => {
                let scan = handlers_scan::required_session(&state, params)?;
                handlers_stores::exclude_project(&mut state, params, &scan)
            }
            "excluded.restore" => {
                let id = required_uuid(params, "id")?;
                handlers_stores::restore_exclusions(&mut state, Some(id))
            }
            "excluded.restoreAll" => handlers_stores::restore_exclusions(&mut state, None),
            "projects.list" => {
                let scan = handlers_scan::required_session(&state, params)?;
                handlers_stores::list_projects(params, &scan)
            }
            "projects.sessions" => handlers_stores::projects_sessions(&mut state, params),
            "projects.setProtection" => handlers_stores::set_project_protection(&mut state, params),
            "projectSpace.list" => handlers_stores::list_project_spaces(&state, params),
            "projectSpace.setProtection" => {
                handlers_stores::set_project_space_protection(&mut state, params)
            }
            "settings.get" => handlers_stores::settings_get(&state),
            "settings.set" => handlers_stores::settings_set(&state, params),
            "plugins.list" => {
                if !params.is_empty() {
                    return Err(RpcError::invalid_params());
                }
                Ok(handlers_plugins::plugins_list_payload(&state))
            }
            "repoRoots.list" => {
                if !params.is_empty() {
                    return Err(RpcError::invalid_params());
                }
                handlers_stores::list_repo_roots(&state)
            }
            "repoRoots.validate" => handlers_stores::validate_repo_root(&state, params),
            "repoRoots.add" => handlers_stores::add_repo_root(&state, params),
            "repoRoots.remove" => handlers_stores::remove_repo_root(&state, params),
            "devCache.resolvePath" => handlers_dev_cache::resolve_dev_cache_path(&state, params),
            "inventory.resolvePath" => handlers_inventory::resolve_inventory_path(&state, params),
            "disk.capacity" => Ok(handlers_stores::disk_capacity(&state)),
            _ => {
                if let Some(handler) = self.extensions.get(method) {
                    return handler(params, state.platform.platform());
                }
                Err(RpcError::method_not_found())
            }
        }
    }
}

impl Drop for RpcServer {
    fn drop(&mut self) {
        self.shutdown(true);
    }
}

fn is_valid_request_id(value: &Value) -> bool {
    matches!(value, Value::Null | Value::String(_) | Value::Number(_))
}

fn is_supported_protocol_version(version: &str) -> bool {
    let mut parts = version.split('.');
    match (parts.next(), parts.next(), parts.next()) {
        (Some("1"), Some(minor), None) => minor.parse::<u32>().is_ok(),
        _ => false,
    }
}

fn result_envelope(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn error_envelope(id: Value, err: &RpcError) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": err.to_json(),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    fn test_server() -> (RpcServer, Arc<Mutex<Vec<Value>>>) {
        let out = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&out);
        let server = RpcServer::new(
            PlatformKind::Macos,
            Arc::new(move |msg| sink.lock().unwrap().push(msg)),
        );
        (server, out)
    }

    #[test]
    fn handshake_ping_and_shutdown_match_rpc_v1_contract() {
        let (mut server, out) = test_server();

        // Pre-handshake requests fail with PROTOCOL_VERSION_MISMATCH (-32000).
        assert!(server.receive_line(r#"{"jsonrpc":"2.0","id":1,"method":"core.ping"}"#));
        assert_eq!(out.lock().unwrap().pop().unwrap()["error"]["code"], -32000);

        // Unknown handshake param fails with Invalid params (-32602).
        assert!(server.receive_line(
            r#"{"jsonrpc":"2.0","id":2,"method":"core.handshake","params":{"protocolVersion":"1.0","extra":1}}"#
        ));
        assert_eq!(out.lock().unwrap().pop().unwrap()["error"]["code"], -32602);

        // Major version mismatch fails with -32000.
        assert!(server.receive_line(
            r#"{"jsonrpc":"2.0","id":3,"method":"core.handshake","params":{"protocolVersion":"2.0"}}"#
        ));
        assert_eq!(out.lock().unwrap().pop().unwrap()["error"]["code"], -32000);

        // Valid handshake succeeds.
        assert!(server.receive_line(
            r#"{"jsonrpc":"2.0","id":4,"method":"core.handshake","params":{"protocolVersion":"1.0","clientVersion":"2.0.0"}}"#
        ));
        let hello = out.lock().unwrap().pop().unwrap();
        assert_eq!(hello["id"], 4);
        assert_eq!(hello["result"]["protocolVersion"], "1.0");
        assert_eq!(hello["result"]["platform"], "macos");
        assert!(hello["result"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("devCache")));

        // Ping succeeds after handshake.
        assert!(server.receive_line(r#"{"jsonrpc":"2.0","id":5,"method":"core.ping"}"#));
        let ping = out.lock().unwrap().pop().unwrap();
        assert_eq!(ping["id"], 5);
        assert_eq!(ping["result"], json!({}));

        // Shutdown returns false to stop read loop.
        assert!(!server.receive_line(r#"{"jsonrpc":"2.0","id":6,"method":"core.shutdown"}"#));
        let bye = out.lock().unwrap().pop().unwrap();
        assert_eq!(bye["id"], 6);
        assert_eq!(bye["result"], json!({}));
    }

    #[test]
    fn malformed_json_and_invalid_batch_return_standard_jsonrpc_errors() {
        let (mut server, out) = test_server();
        assert!(server.receive_line("{not json"));
        let err = out.lock().unwrap().pop().unwrap();
        assert_eq!(err["id"], Value::Null);
        assert_eq!(err["error"]["code"], -32700);

        assert!(server.receive_line("[]"));
        let err = out.lock().unwrap().pop().unwrap();
        assert_eq!(err["error"]["code"], -32600);
    }

    #[test]
    fn dispatches_explicit_pro_extension_methods_only() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&out);
        let mut exts: BTreeMap<String, ExtensionHandler> = BTreeMap::new();
        exts.insert(
            "pro.echo".to_string(),
            Arc::new(|params, platform| {
                Ok(json!({ "platform": platform.as_str(), "echo": params.get("v") }))
            }),
        );
        // Non-pro extension names are ignored for safety.
        exts.insert(
            "unsafe.method".to_string(),
            Arc::new(|_, _| Ok(json!({ "bad": true }))),
        );

        let mut server = RpcServer::with_extensions(
            PlatformKind::Linux,
            exts,
            Arc::new(move |msg| sink.lock().unwrap().push(msg)),
        );
        assert!(server.receive_line(
            r#"{"jsonrpc":"2.0","id":1,"method":"core.handshake","params":{"protocolVersion":"1.0"}}"#
        ));
        out.lock().unwrap().clear();

        assert!(server.receive_line(
            r#"{"jsonrpc":"2.0","id":2,"method":"pro.echo","params":{"v":"ok"}}"#
        ));
        let ok = out.lock().unwrap().pop().unwrap();
        assert_eq!(ok["result"], json!({ "platform": "linux", "echo": "ok" }));

        assert!(server.receive_line(r#"{"jsonrpc":"2.0","id":3,"method":"unsafe.method"}"#));
        let err = out.lock().unwrap().pop().unwrap();
        assert_eq!(err["error"]["code"], -32601);
    }
}
