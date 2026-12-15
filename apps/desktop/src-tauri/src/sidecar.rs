use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use aicleaner_core::platform::DataDirectoryLock;
use aicleaner_rpc::{ExtensionHandler, RpcServer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;

/// Strict method whitelist matching `protocol/rpc-v1.schema.json`.
/// Rust host refuses any method outside this set before dispatching to the core RPC server.
pub const ALLOWED_METHODS: &[&str] = &[
    "core.handshake",
    "core.ping",
    "core.shutdown",
    "scan.start",
    "scan.cancel",
    "report.summary",
    "clients.list",
    "items.query",
    "items.get",
    "items.resolvePath",
    "selection.apply",
    "selection.confirmRisk",
    "trash.preview",
    "trash.execute",
    "uninstall.preview",
    "uninstall.execute",
    "history.list",
    "history.delete",
    "history.clear",
    "excluded.list",
    "excluded.add",
    "excluded.addProject",
    "excluded.restore",
    "excluded.restoreAll",
    "repoRoots.list",
    "repoRoots.validate",
    "repoRoots.add",
    "repoRoots.remove",
    "projects.list",
    "projects.sessions",
    "projects.setProtection",
    "projectSpace.list",
    "projectSpace.setProtection",
    "disk.capacity",
    "settings.get",
    "settings.set",
    "plugins.list",
    "plugins.setEnabled",
    "plugins.reload",
    "inventory.list",
    "inventory.resolvePath",
    "inventory.preview",
    "inventory.execute",
    "devCache.scan",
    "devCache.preview",
    "devCache.execute",
    "devCache.resolvePath",
];

pub fn is_allowed_method(method: &str) -> bool {
    ALLOWED_METHODS.contains(&method)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RpcErrorPayload {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl std::fmt::Display for RpcErrorPayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "RPC error {}: {}", self.code, self.message)
    }
}

pub type NotificationSink = Arc<dyn Fn(Value) + Send + Sync + 'static>;

struct RunningSidecar {
    child: Child,
    stdin: ChildStdin,
}

const IN_PROCESS_SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

struct InProcessWorkerTracker {
    active: Mutex<usize>,
    cvar: Condvar,
}

impl InProcessWorkerTracker {
    fn new() -> Self {
        Self {
            active: Mutex::new(0),
            cvar: Condvar::new(),
        }
    }

    fn enter(&self) {
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_add(1);
    }

    fn exit(&self) {
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        self.cvar.notify_all();
    }

    fn wait_all_timeout(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        while *count > 0 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (guard, result) = self
                .cvar
                .wait_timeout(count, remaining)
                .unwrap_or_else(|e| e.into_inner());
            count = guard;
            if result.timed_out() {
                break;
            }
        }
    }
}

struct InProcessCore {
    server: Arc<RpcServer>,
    workers: Arc<InProcessWorkerTracker>,
    _lock: DataDirectoryLock,
}

enum CoreTransport {
    InProcess(InProcessCore),
    External(RunningSidecar),
}

struct InFlightGuard {
    server: Arc<RpcServer>,
    workers: Arc<InProcessWorkerTracker>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.server.end_in_flight();
        self.workers.exit();
    }
}

pub struct SidecarManager {
    extension_methods: &'static [&'static str],
    extension_handlers: BTreeMap<String, ExtensionHandler>,
    binary_override: Option<PathBuf>,
    force_in_process: bool,
    env_overrides: Vec<(String, String)>,
    lifecycle_lock: Arc<tokio::sync::Mutex<()>>,
    transport: Arc<Mutex<Option<CoreTransport>>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, RpcErrorPayload>>>>>,
    next_id: AtomicU64,
    notification_sink: Arc<Mutex<Option<NotificationSink>>>,
    last_handshake_params: Arc<Mutex<Option<Value>>>,
    active_scan_id: Arc<Mutex<Option<String>>>,
    latest_scan_id: Arc<Mutex<Option<String>>>,
}

impl SidecarManager {
    pub fn new(binary_override: Option<PathBuf>) -> Self {
        Self {
            extension_methods: &[],
            extension_handlers: BTreeMap::new(),
            binary_override,
            force_in_process: false,
            env_overrides: Vec::new(),
            lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
            transport: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
            notification_sink: Arc::new(Mutex::new(None)),
            last_handshake_params: Arc::new(Mutex::new(None)),
            active_scan_id: Arc::new(Mutex::new(None)),
            latest_scan_id: Arc::new(Mutex::new(None)),
        }
    }

    /// Creates a manager that always runs `aicleaner-rpc` in-process, ignoring any external
    /// `AI_CLEANER_SIDECAR_PATH` environment override.
    pub fn new_in_process() -> Self {
        let mut manager = Self::new(None);
        manager.force_in_process = true;
        manager
    }

    pub fn latest_scan_id(&self) -> Option<String> {
        self.latest_scan_id.lock().ok().and_then(|g| g.clone())
    }

    /// Adds individual `pro.*` method names from the distribution's build configuration.
    pub fn with_extension_methods(mut self, methods: &'static [&'static str]) -> Self {
        self.extension_methods = methods;
        self
    }

    /// Registers in-process `pro.*` extension method handlers directly on the embedded `RpcServer`.
    pub fn with_extension_handlers(
        mut self,
        handlers: BTreeMap<String, ExtensionHandler>,
    ) -> Self {
        self.extension_handlers = handlers
            .into_iter()
            .filter(|(k, _)| Self::is_valid_extension_name(k))
            .collect();
        self
    }

    fn is_valid_extension_name(method: &str) -> bool {
        method.starts_with("pro.") && method.len() > 4 && !method.contains('*')
    }

    fn allows_method(&self, method: &str) -> bool {
        is_allowed_method(method)
            || (Self::is_valid_extension_name(method)
                && (self.extension_methods.contains(&method)
                    || self.extension_handlers.contains_key(method)))
    }

    #[cfg(test)]
    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env_overrides.push((key.into(), value.into()));
        self
    }

    pub fn set_notification_sink(&self, sink: NotificationSink) {
        if let Ok(mut guard) = self.notification_sink.lock() {
            *guard = Some(sink);
        }
    }

    /// Resolves an explicitly requested external `aicleaner-core` CLI binary (debug/test only).
    /// Production builds always run `aicleaner-rpc` in-process and do not spawn external binaries.
    pub fn resolve_sidecar_path(&self) -> Result<PathBuf, RpcErrorPayload> {
        if let Some(ref custom) = self.binary_override {
            if custom.exists() {
                return Ok(custom.clone());
            }
            return Err(sidecar_not_found_error(
                &custom.to_string_lossy(),
            ));
        }
        #[cfg(any(debug_assertions, test))]
        if let Ok(env_path) = std::env::var("AI_CLEANER_SIDECAR_PATH") {
            let trimmed = env_path.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed);
                if candidate.exists() {
                    return Ok(candidate);
                }
            }
        }

        let exe_name = if cfg!(windows) {
            "aicleaner-core.exe"
        } else {
            "aicleaner-core"
        };

        #[cfg(any(debug_assertions, test))]
        {
            let search_roots: Vec<PathBuf> = [
                std::env::current_dir().ok(),
                option_env!("CARGO_MANIFEST_DIR").map(PathBuf::from),
            ]
            .into_iter()
            .flatten()
            .collect();

            for root in search_roots {
                for ancestor in root.ancestors().take(5) {
                    for config in ["debug", "release"] {
                        let candidate = ancestor.join("target").join(config).join(exe_name);
                        if candidate.exists() {
                            return Ok(candidate);
                        }
                    }
                }
            }
        }

        Err(sidecar_not_found_error(exe_name))
    }

    fn explicit_external_binary(&self) -> Option<PathBuf> {
        if self.force_in_process {
            return None;
        }
        if let Some(ref custom) = self.binary_override {
            return Some(custom.clone());
        }
        #[cfg(any(debug_assertions, test))]
        if let Ok(env_path) = std::env::var("AI_CLEANER_SIDECAR_PATH") {
            let trimmed = env_path.trim();
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
        None
    }

    fn ensure_started(&self) -> Result<bool, RpcErrorPayload> {
        let mut guard = self.transport.lock().map_err(|_| RpcErrorPayload {
            code: -32091,
            message: "sidecar lock poisoned".into(),
            data: None,
        })?;

        match guard.as_mut() {
            Some(CoreTransport::InProcess(_)) => return Ok(false),
            Some(CoreTransport::External(running)) => match running.child.try_wait() {
                Ok(None) => return Ok(false),
                _ => {
                    *guard = None;
                }
            },
            None => {}
        }

        if let Some(bin_path) = self.explicit_external_binary() {
            let running = self.spawn_external_sidecar(&bin_path)?;
            *guard = Some(CoreTransport::External(running));
            return Ok(true);
        }

        let in_process = self.start_in_process_core()?;
        *guard = Some(CoreTransport::InProcess(in_process));
        Ok(true)
    }

    fn start_in_process_core(&self) -> Result<InProcessCore, RpcErrorPayload> {
        let platform = aicleaner_rpc::stdio::build_platform_adapter_with_env(&self.env_overrides);
        let lock = DataDirectoryLock::acquire(&platform.user_data_directory()).map_err(|err| {
            RpcErrorPayload {
                code: -32092,
                message: format!("无法获取数据目录锁: {err}"),
                data: Some(json!({
                    "name": "SIDECAR_LOCK_FAILED",
                    "localizedMessage": {
                        "key": "host.sidecar.spawnFailed",
                        "params": { "detail": err.to_string() }
                    }
                })),
            }
        })?;

        let pending_ref = Arc::clone(&self.pending);
        let sink_ref = Arc::clone(&self.notification_sink);
        let active_scan_ref = Arc::clone(&self.active_scan_id);
        let latest_scan_ref = Arc::clone(&self.latest_scan_id);

        let server = Arc::new(RpcServer::with_platform_and_extensions(
            platform,
            self.extension_handlers.clone(),
            Arc::new(move |msg| {
                handle_core_message(
                    msg,
                    &pending_ref,
                    &sink_ref,
                    &active_scan_ref,
                    &latest_scan_ref,
                );
            }),
        ));

        Ok(InProcessCore {
            server,
            workers: Arc::new(InProcessWorkerTracker::new()),
            _lock: lock,
        })
    }

    fn spawn_external_sidecar(&self, bin_path: &Path) -> Result<RunningSidecar, RpcErrorPayload> {
        if !bin_path.exists() {
            return Err(sidecar_not_found_error(&bin_path.to_string_lossy()));
        }

        let mut command = Command::new(bin_path);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        for (k, v) in &self.env_overrides {
            command.env(k, v);
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = command.spawn().map_err(|err| RpcErrorPayload {
            code: -32092,
            message: format!("启动核心服务失败: {err}"),
            data: Some(json!({
                "name": "SIDECAR_SPAWN_FAILED",
                "localizedMessage": {
                    "key": "host.sidecar.spawnFailed",
                    "params": { "detail": err.to_string() }
                }
            })),
        })?;

        let stdin = child.stdin.take().ok_or_else(|| RpcErrorPayload {
            code: -32092,
            message: "核心服务 stdin 管道不可用".into(),
            data: Some(json!({
                "name": "SIDECAR_PIPE_UNAVAILABLE",
                "localizedMessage": { "key": "host.sidecar.stdinUnavailable" }
            })),
        })?;
        let stdout = child.stdout.take().ok_or_else(|| RpcErrorPayload {
            code: -32092,
            message: "核心服务 stdout 管道不可用".into(),
            data: Some(json!({
                "name": "SIDECAR_PIPE_UNAVAILABLE",
                "localizedMessage": { "key": "host.sidecar.stdoutUnavailable" }
            })),
        })?;

        let pending_ref = Arc::clone(&self.pending);
        let transport_ref = Arc::clone(&self.transport);
        let sink_ref = Arc::clone(&self.notification_sink);
        let active_scan_ref = Arc::clone(&self.active_scan_id);
        let latest_scan_ref = Arc::clone(&self.latest_scan_id);

        std::thread::Builder::new()
            .name("aicleaner-sidecar-stdout".into())
            .spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    let Ok(raw) = line else { break };
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    handle_core_message(
                        msg,
                        &pending_ref,
                        &sink_ref,
                        &active_scan_ref,
                        &latest_scan_ref,
                    );
                }

                // Sidecar stdout closed: clear process handle, fail in-flight callers, and
                // synthesize a failed scan.completed event if a scan was active.
                if let Ok(mut guard) = transport_ref.lock() {
                    *guard = None;
                }
                if let Ok(mut map) = pending_ref.lock() {
                    for (_, tx) in map.drain() {
                        let _ = tx.send(Err(sidecar_exited_error()));
                    }
                }
                let orphaned_scan = active_scan_ref.lock().ok().and_then(|mut active| active.take());
                if let Ok(mut latest) = latest_scan_ref.lock() {
                    *latest = None;
                }
                if let Some(scan_id) = orphaned_scan {
                    let failure = json!({
                        "jsonrpc": "2.0",
                        "method": "scan.completed",
                        "params": {
                            "scanId": scan_id,
                            "status": "failed",
                            "reportRevision": 0,
                            "summary": null,
                            "error": sidecar_exited_error()
                        }
                    });
                    emit_notification(&sink_ref, failure);
                }
            })
            .map_err(|err| RpcErrorPayload {
                code: -32092,
                message: format!("启动读取线程失败: {err}"),
                data: Some(json!({
                    "name": "SIDECAR_READER_FAILED",
                    "localizedMessage": {
                        "key": "host.sidecar.readerFailed",
                        "params": { "detail": err.to_string() }
                    }
                })),
            })?;

        Ok(RunningSidecar { child, stdin })
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, RpcErrorPayload> {
        if !self.allows_method(method) {
            return Err(RpcErrorPayload {
                code: -32601,
                message: format!("Method not allowed by host whitelist: {method}"),
                data: Some(json!({ "name": "METHOD_NOT_ALLOWED" })),
            });
        }

        // Serialize startup and handshake replay so concurrent requests cannot race ahead of
        // `core.handshake` after a cold start, `core.shutdown`, or external sidecar restart.
        {
            let _lifecycle = self.lifecycle_lock.lock().await;
            let freshly_started = self.ensure_started()?;
            if method == "core.handshake" {
                if let Ok(mut guard) = self.last_handshake_params.lock() {
                    *guard = Some(params.clone());
                }
                return self.send_rpc_request(method, params).await;
            } else if freshly_started {
                let saved_handshake = self
                    .last_handshake_params
                    .lock()
                    .ok()
                    .and_then(|guard| guard.clone());
                if let Some(handshake_params) = saved_handshake {
                    self.send_rpc_request("core.handshake", handshake_params).await?;
                }
            }
        }

        let response = self.send_rpc_request(method, params).await;
        if method == "core.shutdown" {
            // For in-process transport, drain in-flight workers and active scans before dropping
            // `DataDirectoryLock` so a restarted instance cannot race with an in-progress write.
            let _lifecycle = self.lifecycle_lock.lock().await;
            let in_process_to_stop = self.transport.lock().ok().and_then(|mut guard| {
                if matches!(*guard, Some(CoreTransport::InProcess(_))) {
                    guard.take()
                } else {
                    None
                }
            });
            if let Some(CoreTransport::InProcess(core)) = in_process_to_stop {
                if let Ok(mut active) = self.active_scan_id.lock() {
                    *active = None;
                }
                if let Ok(mut latest) = self.latest_scan_id.lock() {
                    *latest = None;
                }
                let _ = tokio::task::spawn_blocking(move || {
                    core.server.shutdown(true);
                    core.workers.wait_all_timeout(IN_PROCESS_SHUTDOWN_DRAIN_TIMEOUT);
                    drop(core);
                })
                .await;
            }
        }
        response
    }

    async fn send_rpc_request(&self, method: &str, params: Value) -> Result<Value, RpcErrorPayload> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut map = self.pending.lock().map_err(|_| RpcErrorPayload {
                code: -32091,
                message: "pending map lock poisoned".into(),
                data: None,
            })?;
            map.insert(id, tx);
        }

        let normalized_params = if params.is_null() { json!({}) } else { params };
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": normalized_params
        });

        let dispatch_target: Result<Option<(Arc<RpcServer>, Arc<InProcessWorkerTracker>)>, std::io::Error> = {
            let mut guard = self.transport.lock().map_err(|_| RpcErrorPayload {
                code: -32091,
                message: "sidecar lock poisoned".into(),
                data: None,
            })?;
            match guard.as_mut() {
                Some(CoreTransport::InProcess(core)) => {
                    core.workers.enter();
                    core.server.begin_in_flight();
                    Ok(Some((Arc::clone(&core.server), Arc::clone(&core.workers))))
                }
                Some(CoreTransport::External(running)) => {
                    let encoded = format!("{payload}\n");
                    running
                        .stdin
                        .write_all(encoded.as_bytes())
                        .and_then(|_| running.stdin.flush())
                        .map(|()| None)
                }
                None => Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "sidecar not running",
                )),
            }
        };

        match dispatch_target {
            Ok(Some((server, workers))) => {
                tokio::task::spawn_blocking(move || {
                    let _guard = InFlightGuard {
                        server: Arc::clone(&server),
                        workers,
                    };
                    let _ = server.handle_payload(payload);
                });
            }
            Ok(None) => {}
            Err(err) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                return Err(RpcErrorPayload {
                    code: -32094,
                    message: format!("写入核心服务失败: {err}"),
                    data: Some(json!({
                        "name": "SIDECAR_WRITE_FAILED",
                        "localizedMessage": {
                            "key": "host.sidecar.writeFailed",
                            "params": { "detail": err.to_string() }
                        }
                    })),
                });
            }
        }

        // Long operations like `trash.execute` / `uninstall.execute` / `inventory.execute` / `devCache.execute` get a generous timeout.
        let timeout = match method {
            "trash.execute" | "uninstall.execute" | "inventory.execute" | "devCache.execute" => {
                Duration::from_secs(180)
            }
            "uninstall.preview" | "devCache.scan" | "devCache.preview" => Duration::from_secs(60),
            _ => Duration::from_secs(45),
        };

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(RpcErrorPayload {
                code: -32093,
                message: "核心服务响应通道已关闭".into(),
                data: Some(json!({
                    "name": "SIDECAR_CHANNEL_CLOSED",
                    "localizedMessage": { "key": "host.sidecar.channelClosed" }
                })),
            }),
            Err(_) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                Err(RpcErrorPayload {
                    code: -32095,
                    message: format!("核心服务请求超时: {method}"),
                    data: Some(json!({
                        "name": "SIDECAR_TIMEOUT",
                        "localizedMessage": {
                            "key": "host.sidecar.timeout",
                            "params": { "method": method }
                        }
                    })),
                })
            }
        }
    }

    pub fn shutdown_blocking(&self) {
        if let Ok(mut active) = self.active_scan_id.lock() {
            *active = None;
        }
        if let Ok(mut latest) = self.latest_scan_id.lock() {
            *latest = None;
        }
        let mut guard = match self.transport.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        match guard.take() {
            Some(CoreTransport::InProcess(core)) => {
                drop(guard);
                core.server.shutdown(true);
                core.workers
                    .wait_all_timeout(IN_PROCESS_SHUTDOWN_DRAIN_TIMEOUT);
                drop(core);
            }
            Some(CoreTransport::External(mut running)) => {
                drop(guard);
                let id = self.next_id.fetch_add(1, Ordering::Relaxed);
                let msg = format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"method\":\"core.shutdown\",\"params\":{{}}}}\n"
                );
                let _ = running.stdin.write_all(msg.as_bytes());
                let _ = running.stdin.flush();
                drop(running.stdin);
                for _ in 0..20 {
                    if let Ok(Some(_)) = running.child.try_wait() {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                let _ = running.child.kill();
                let _ = running.child.wait();
            }
            None => {}
        }
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.shutdown_blocking();
    }
}

fn handle_core_message(
    msg: Value,
    pending_ref: &Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, RpcErrorPayload>>>>>,
    sink_ref: &Arc<Mutex<Option<NotificationSink>>>,
    active_scan_ref: &Arc<Mutex<Option<String>>>,
    latest_scan_ref: &Arc<Mutex<Option<String>>>,
) {
    if let Some(id_val) = msg.get("id").and_then(Value::as_u64) {
        let sender = pending_ref
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id_val));
        if let Some(tx) = sender {
            if let Some(err_val) = msg.get("error") {
                let parsed = serde_json::from_value::<RpcErrorPayload>(err_val.clone())
                    .unwrap_or_else(|_| RpcErrorPayload {
                        code: -32603,
                        message: err_val.to_string(),
                        data: None,
                    });
                let _ = tx.send(Err(parsed));
            } else {
                let result = msg.get("result").cloned().unwrap_or(Value::Null);
                if let Some(scan_id) = result.get("scanId").and_then(Value::as_str) {
                    if let Ok(mut active) = active_scan_ref.lock() {
                        *active = Some(scan_id.to_string());
                    }
                    if let Ok(mut latest) = latest_scan_ref.lock() {
                        *latest = Some(scan_id.to_string());
                    }
                }
                let _ = tx.send(Ok(result));
            }
        }
    } else if let Some(method) = msg.get("method").and_then(Value::as_str) {
        if method == "scan.progress" {
            if let Some(scan_id) = msg
                .get("params")
                .and_then(|p| p.get("scanId"))
                .and_then(Value::as_str)
            {
                if let Ok(mut active) = active_scan_ref.lock() {
                    *active = Some(scan_id.to_string());
                }
            }
        } else if method == "scan.completed" {
            if let Ok(mut active) = active_scan_ref.lock() {
                *active = None;
            }
        }
        emit_notification(sink_ref, msg);
    }
}

pub fn host_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

fn sidecar_not_found_error(exe_name: &str) -> RpcErrorPayload {
    RpcErrorPayload {
        code: -32090,
        message: format!(
            "无法定位核心服务进程 ({exe_name})，请先构建 aicleaner-core 或重新安装应用。"
        ),
        data: Some(json!({
            "name": "SIDECAR_NOT_FOUND",
            "localizedMessage": {
                "key": "host.sidecar.notFound",
                "params": { "exe": exe_name }
            }
        })),
    }
}

fn sidecar_exited_error() -> RpcErrorPayload {
    RpcErrorPayload {
        code: -32093,
        message: "核心服务进程已退出，请重试或重新扫描。".into(),
        data: Some(json!({
            "name": "SIDECAR_EXITED",
            "localizedMessage": { "key": "host.sidecar.exited" }
        })),
    }
}

fn emit_notification(sink_ref: &Arc<Mutex<Option<NotificationSink>>>, payload: Value) {
    if let Ok(guard) = sink_ref.lock() {
        if let Some(ref sink) = *guard {
            sink(payload);
        }
    }
}

pub fn validate_existing_path_from_core(raw: &str) -> Result<PathBuf, crate::HostError> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(crate::HostError::new("host.reveal.invalidPath", "无效路径"));
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(crate::HostError::new(
            "host.reveal.absolutePathOnly",
            "仅允许显示绝对路径",
        ));
    }
    Ok(path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whitelist_enforces_exact_rpc_v1_methods() {
        assert_eq!(ALLOWED_METHODS.len(), 47);
        assert!(!is_allowed_method("customDirs.list"));
        assert!(is_allowed_method("core.handshake"));
        assert!(is_allowed_method("items.resolvePath"));
        assert!(is_allowed_method("trash.execute"));
        assert!(is_allowed_method("uninstall.preview"));
        assert!(is_allowed_method("uninstall.execute"));
        assert!(is_allowed_method("excluded.addProject"));
        assert!(is_allowed_method("plugins.list"));
        assert!(is_allowed_method("plugins.setEnabled"));
        assert!(is_allowed_method("plugins.reload"));
        assert!(is_allowed_method("inventory.list"));
        assert!(is_allowed_method("inventory.resolvePath"));
        assert!(is_allowed_method("inventory.preview"));
        assert!(is_allowed_method("inventory.execute"));
        assert!(is_allowed_method("devCache.scan"));
        assert!(is_allowed_method("devCache.preview"));
        assert!(is_allowed_method("devCache.execute"));
        assert!(is_allowed_method("devCache.resolvePath"));
        assert!(is_allowed_method("repoRoots.list"));
        assert!(is_allowed_method("repoRoots.validate"));
        assert!(is_allowed_method("projectSpace.list"));
        assert!(is_allowed_method("projectSpace.setProtection"));
        assert!(is_allowed_method("repoRoots.add"));
        assert!(is_allowed_method("repoRoots.remove"));
        assert!(!is_allowed_method("fs.remove"));
        assert!(!is_allowed_method("shell.exec"));
        assert!(!is_allowed_method("core.unknown"));
    }

    #[tokio::test]
    async fn extensions_require_exact_pro_method_names() {
        let manager = SidecarManager::new(None)
            .with_extension_methods(&["pro.vault.echo", "fs.remove"]);
        assert!(manager.allows_method("core.ping"));
        assert!(manager.allows_method("pro.vault.echo"));
        assert!(!manager.allows_method("pro.vault.other"));
        for method in ["fs.remove", "pro.vault.*", "pro.vault.other"] {
            let error = manager.request(method, json!({})).await.unwrap_err();
            assert_eq!(error.code, -32601);
        }
        assert!(!SidecarManager::new(None).allows_method("pro.vault.echo"));
    }

    #[tokio::test]
    async fn rejects_unlisted_methods_before_spawning_sidecar() {
        let manager = SidecarManager::new(Some(PathBuf::from("/nonexistent/aicleaner-core")));
        let err = manager
            .request("dangerous.delete", json!({ "path": "/" }))
            .await
            .expect_err("unlisted method must be rejected");
        assert_eq!(err.code, -32601);
    }

    #[tokio::test]
    async fn in_process_core_handshake_ping_scan_and_resolve_path() {
        let temp_dir = std::env::temp_dir().join(format!(
            "aicl-in-process-core-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(temp_dir.join(".codex").join("tmp")).unwrap();
        std::fs::write(
            temp_dir.join(".codex").join("tmp").join("in-process-probe.tmp"),
            "hello in-process rust core",
        )
        .unwrap();

        let mut handlers: BTreeMap<String, ExtensionHandler> = BTreeMap::new();
        handlers.insert(
            "pro.vault.echo".to_string(),
            Arc::new(|params, platform| {
                Ok(json!({
                    "echo": params.get("value").cloned().unwrap_or(Value::Null),
                    "platform": platform.as_str(),
                }))
            }),
        );

        let manager = SidecarManager::new_in_process()
            .with_extension_handlers(handlers)
            .with_env("AI_CLEANER_HOME", temp_dir.to_string_lossy().to_string());

        let notifications = Arc::new(Mutex::new(Vec::<Value>::new()));
        let notifications_copy = Arc::clone(&notifications);
        manager.set_notification_sink(Arc::new(move |msg| {
            notifications_copy.lock().unwrap().push(msg);
        }));

        let hello = manager
            .request(
                "core.handshake",
                json!({ "protocolVersion": "1.0", "clientVersion": "in-process-test", "locale": "zh-Hans" }),
            )
            .await
            .expect("in-process handshake succeeds");
        assert!(matches!(
            *manager.transport.lock().unwrap(),
            Some(CoreTransport::InProcess(_))
        ));
        assert_eq!(hello["protocolVersion"], "1.0");
        assert_eq!(hello["platform"], host_platform_name());

        let ping = manager
            .request("core.ping", json!({}))
            .await
            .expect("in-process ping succeeds");
        assert!(ping.is_object());

        let ext = manager
            .request("pro.vault.echo", json!({ "value": 42 }))
            .await
            .expect("in-process pro extension succeeds");
        assert_eq!(ext["echo"], 42);
        assert_eq!(ext["platform"], host_platform_name());

        let cap = manager
            .request("disk.capacity", json!({}))
            .await
            .expect("disk capacity succeeds");
        assert!(cap.get("total").is_some());

        let started = manager
            .request("scan.start", json!({}))
            .await
            .expect("scan.start succeeds");
        let scan_id = started["scanId"].as_str().expect("scanId string").to_string();

        let mut completed = false;
        for _ in 0..100 {
            if notifications
                .lock()
                .unwrap()
                .iter()
                .any(|n| n["method"] == "scan.completed" && n["params"]["scanId"] == scan_id)
            {
                completed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(completed, "expected scan.completed notification");

        let query = manager
            .request("items.query", json!({ "scanId": scan_id, "offset": 0, "limit": 50 }))
            .await
            .expect("items.query succeeds");
        assert!(query["total"].as_u64().unwrap_or(0) >= 1);

        let first_id = query["items"][0]["id"].as_str().expect("first item id");
        let resolved = manager
            .request(
                "items.resolvePath",
                json!({ "scanId": scan_id, "itemId": first_id }),
            )
            .await
            .expect("items.resolvePath succeeds");
        assert!(validate_existing_path_from_core(resolved["path"].as_str().unwrap()).is_ok());

        manager.shutdown_blocking();
        assert!(manager.latest_scan_id().is_none());
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn in_process_handler_panic_returns_internal_error_and_keeps_core_alive() {
        let temp_dir = std::env::temp_dir().join(format!(
            "aicl-in-process-panic-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let mut handlers: BTreeMap<String, ExtensionHandler> = BTreeMap::new();
        handlers.insert(
            "pro.test.boom".to_string(),
            Arc::new(|_params, _platform| panic!("simulated handler panic")),
        );

        let manager = SidecarManager::new_in_process()
            .with_extension_handlers(handlers)
            .with_env("AI_CLEANER_HOME", temp_dir.to_string_lossy().to_string());

        manager
            .request("core.handshake", json!({ "protocolVersion": "1.0" }))
            .await
            .expect("handshake succeeds");

        let err = manager
            .request("pro.test.boom", json!({}))
            .await
            .expect_err("panicking handler should return -32603");
        assert_eq!(err.code, -32603);

        let ping = manager
            .request("core.ping", json!({}))
            .await
            .expect("core remains responsive after caught panic");
        assert!(ping.is_object());

        manager.shutdown_blocking();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn in_process_shutdown_waits_for_in_flight_worker_before_releasing_lock() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

        let temp_dir = std::env::temp_dir().join(format!(
            "aicl-in-process-drain-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let started = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(AtomicBool::new(false));
        let started_clone = Arc::clone(&started);
        let finished_clone = Arc::clone(&finished);

        let mut handlers: BTreeMap<String, ExtensionHandler> = BTreeMap::new();
        handlers.insert(
            "pro.test.slow".to_string(),
            Arc::new(move |_params, _platform| {
                started_clone.store(true, AtomicOrdering::SeqCst);
                std::thread::sleep(Duration::from_millis(250));
                finished_clone.store(true, AtomicOrdering::SeqCst);
                Ok(json!({ "done": true }))
            }),
        );

        let manager = Arc::new(
            SidecarManager::new_in_process()
                .with_extension_handlers(handlers)
                .with_env("AI_CLEANER_HOME", temp_dir.to_string_lossy().to_string()),
        );

        manager
            .request("core.handshake", json!({ "protocolVersion": "1.0" }))
            .await
            .expect("handshake succeeds");

        let slow_mgr = Arc::clone(&manager);
        let slow_task = tokio::spawn(async move { slow_mgr.request("pro.test.slow", json!({})).await });

        for _ in 0..100 {
            if started.load(AtomicOrdering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(started.load(AtomicOrdering::SeqCst), "slow worker should have started");
        assert!(!finished.load(AtomicOrdering::SeqCst), "slow worker should still be running");

        manager
            .request("core.shutdown", json!({}))
            .await
            .expect("core.shutdown succeeds");

        // `core.shutdown` must have drained the in-flight worker before returning & dropping lock.
        assert!(
            finished.load(AtomicOrdering::SeqCst),
            "shutdown must wait for in-flight worker before releasing DataDirectoryLock"
        );
        let slow_res = slow_task.await.expect("join slow task").expect("slow RPC succeeds");
        assert_eq!(slow_res["done"], true);

        // Lock must now be released so a fresh lock acquisition succeeds.
        let lock = DataDirectoryLock::acquire(&temp_dir.join(".aicleaner-data"))
            .expect("lock released after drained shutdown");
        drop(lock);
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn concurrent_requests_after_shutdown_replay_handshake_without_race() {
        let temp_dir = std::env::temp_dir().join(format!(
            "aicl-in-process-concurrent-handshake-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let manager = Arc::new(
            SidecarManager::new_in_process()
                .with_env("AI_CLEANER_HOME", temp_dir.to_string_lossy().to_string()),
        );

        manager
            .request("core.handshake", json!({ "protocolVersion": "1.0" }))
            .await
            .expect("initial handshake succeeds");
        manager
            .request("core.shutdown", json!({}))
            .await
            .expect("shutdown succeeds");

        let mut tasks = Vec::new();
        for _ in 0..8 {
            let mgr = Arc::clone(&manager);
            tasks.push(tokio::spawn(async move { mgr.request("core.ping", json!({})).await }));
        }
        for task in tasks {
            let res = task
                .await
                .expect("join task")
                .expect("concurrent post-shutdown request must not race handshake");
            assert!(res.is_object());
        }

        manager.shutdown_blocking();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[tokio::test]
    async fn real_sidecar_handshake_ping_and_scan_when_binary_available() {
        let probe = SidecarManager::new(None);
        let Ok(binary) = probe.resolve_sidecar_path() else {
            return;
        };

        let temp_dir = std::env::temp_dir().join(format!(
            "aicl-rust-sidecar-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(temp_dir.join("data")).unwrap();
        std::fs::create_dir_all(temp_dir.join("local")).unwrap();
        std::fs::create_dir_all(temp_dir.join("roaming")).unwrap();
        std::fs::create_dir_all(temp_dir.join(".codex").join("tmp")).unwrap();
        std::fs::write(
            temp_dir.join(".codex").join("tmp").join("probe.tmp"),
            "hello world",
        )
        .unwrap();

        let manager = SidecarManager::new(Some(binary))
            .with_env("AI_CLEANER_HOME", temp_dir.to_string_lossy().to_string())
            .with_env("HOME", temp_dir.to_string_lossy().to_string())
            .with_env("USERPROFILE", temp_dir.to_string_lossy().to_string())
            .with_env(
                "LOCALAPPDATA",
                temp_dir.join("local").to_string_lossy().to_string(),
            )
            .with_env(
                "APPDATA",
                temp_dir.join("roaming").to_string_lossy().to_string(),
            )
            .with_env(
                "XDG_DATA_HOME",
                temp_dir.join("data").to_string_lossy().to_string(),
            );

        let notifications = Arc::new(Mutex::new(Vec::<Value>::new()));
        let notifications_copy = Arc::clone(&notifications);
        manager.set_notification_sink(Arc::new(move |msg| {
            notifications_copy.lock().unwrap().push(msg);
        }));

        let hello = manager
            .request(
                "core.handshake",
                json!({ "protocolVersion": "1.0", "clientVersion": "rust-test", "locale": "zh-Hans" }),
            )
            .await
            .expect("handshake succeeds");
        assert_eq!(hello["protocolVersion"], "1.0");
        assert_eq!(hello["platform"], host_platform_name());

        let ping = manager
            .request("core.ping", json!({}))
            .await
            .expect("ping succeeds");
        assert!(ping.is_object());

        let cap = manager
            .request("disk.capacity", json!({}))
            .await
            .expect("disk capacity succeeds");
        assert!(cap.get("total").is_some());

        let started = manager
            .request("scan.start", json!({}))
            .await
            .expect("scan.start succeeds");
        let scan_id = started["scanId"].as_str().expect("scanId string").to_string();

        // Wait for scan.completed notification
        let mut completed = false;
        for _ in 0..100 {
            if notifications
                .lock()
                .unwrap()
                .iter()
                .any(|n| n["method"] == "scan.completed" && n["params"]["scanId"] == scan_id)
            {
                completed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(completed, "expected scan.completed notification");

        let query = manager
            .request("items.query", json!({ "scanId": scan_id, "offset": 0, "limit": 50 }))
            .await
            .expect("items.query succeeds");
        assert!(query["total"].as_u64().unwrap_or(0) >= 1);

        let first_id = query["items"][0]["id"].as_str().expect("first item id");
        let resolved = manager
            .request(
                "items.resolvePath",
                json!({ "scanId": scan_id, "itemId": first_id }),
            )
            .await
            .expect("items.resolvePath succeeds");
        assert!(validate_existing_path_from_core(resolved["path"].as_str().unwrap()).is_ok());

        manager.shutdown_blocking();
        assert!(manager.latest_scan_id().is_none());
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn handshake_preserves_frontend_and_sidecar_build_versions() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir = std::env::temp_dir().join(format!(
            "aicl-rust-sidecar-version-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();
        // A separately built sidecar must keep its version when used by this host.
        let script = temp_dir.join("version-sidecar.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
read line1
client_version=$(printf '%s' "$line1" | sed -E 's/.*"clientVersion":"([^"]*)".*/\1/')
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"1.0","coreVersion":"2.4.1-dev.3","platform":"macos","capabilities":["scan"],"echoClientVersion":"%s"}}\n' "$client_version"
"#,
        )
        .unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();

        let manager = SidecarManager::new(Some(script));
        let hello = manager
            .request(
                "core.handshake",
                json!({ "protocolVersion": "1.0", "clientVersion": "2.4.2" }),
            )
            .await
            .expect("handshake succeeds");

        assert_eq!(hello["echoClientVersion"], "2.4.2");
        assert_eq!(hello["protocolVersion"], "1.0");
        assert_eq!(hello["coreVersion"], "2.4.1-dev.3");

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn emits_failed_scan_completed_when_sidecar_exits_mid_scan() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir = std::env::temp_dir().join(format!(
            "aicl-rust-sidecar-crash-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let script = temp_dir.join("crash-sidecar.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
read line1
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"1.0","coreVersion":"1.0","platform":"macos","capabilities":["scan"]}}'
read line2
echo '{"jsonrpc":"2.0","id":2,"result":{"scanId":"scan-crash-1"}}'
echo '{"jsonrpc":"2.0","method":"scan.progress","params":{"scanId":"scan-crash-1","stage":"analyzingCacheFiles","scannedFileCount":0,"cleanableBytes":0,"clients":[]}}'
exit 139
"#,
        )
        .unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();

        let manager = SidecarManager::new(Some(script));
        let notifications = Arc::new(Mutex::new(Vec::<Value>::new()));
        let notifications_copy = Arc::clone(&notifications);
        manager.set_notification_sink(Arc::new(move |msg| {
            notifications_copy.lock().unwrap().push(msg);
        }));

        let _ = manager
            .request("core.handshake", json!({ "protocolVersion": "1.0" }))
            .await
            .expect("handshake succeeds");
        let started = manager
            .request("scan.start", json!({}))
            .await
            .expect("scan.start succeeds");
        assert_eq!(started["scanId"], "scan-crash-1");

        let mut failed_event: Option<Value> = None;
        for _ in 0..60 {
            if let Some(found) = notifications.lock().unwrap().iter().find(|n| {
                n["method"] == "scan.completed" && n["params"]["scanId"] == "scan-crash-1"
            }) {
                failed_event = Some(found.clone());
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let event = failed_event.expect("expected synthetic failed scan.completed");
        assert_eq!(event["params"]["status"], "failed");
        assert_eq!(event["params"]["error"]["data"]["name"], "SIDECAR_EXITED");
        assert_eq!(
            event["params"]["error"]["data"]["localizedMessage"]["key"],
            "host.sidecar.exited"
        );

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
