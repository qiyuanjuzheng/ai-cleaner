use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use aicleaner_core::models::LocalizedMessage;
use aicleaner_core::platform::PlatformKind;
use aicleaner_core::rules::BuiltInCatalog;
use aicleaner_core::CORE_VERSION;
use serde_json::{json, Map, Value};

pub const PROTOCOL_VERSION: &str = "1.0";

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

/// Optional build-time extension handler for `pro.*` methods (ADR-0001 §4.3).
pub type ExtensionHandler =
    Arc<dyn Fn(&Map<String, Value>, PlatformKind) -> Result<Value, RpcError> + Send + Sync>;

/// Outbound JSON-RPC message sink (responses and notifications).
pub type MessageEmitter = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub name: Option<String>,
    pub reason: Option<String>,
    pub localized_message: Option<LocalizedMessage>,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            name: None,
            reason: None,
            localized_message: None,
        }
    }

    pub fn with_name(code: i64, message: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            name: Some(name.into()),
            reason: None,
            localized_message: None,
        }
    }

    pub fn parse_error() -> Self {
        Self::new(-32700, "Parse error")
    }

    pub fn invalid_request() -> Self {
        Self::new(-32600, "Invalid Request")
    }

    pub fn method_not_found() -> Self {
        Self::new(-32601, "Method not found")
    }

    pub fn invalid_params() -> Self {
        Self::new(-32602, "Invalid params")
    }

    pub fn internal_error() -> Self {
        Self::new(-32603, "Internal error")
    }

    pub fn version_mismatch() -> Self {
        Self::with_name(
            -32000,
            "Protocol version mismatch",
            "PROTOCOL_VERSION_MISMATCH",
        )
    }

    pub fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("code".to_string(), json!(self.code));
        obj.insert("message".to_string(), json!(self.message));
        if let Some(name) = &self.name {
            let mut data = Map::new();
            data.insert("name".to_string(), json!(name));
            if let Some(reason) = &self.reason {
                data.insert("reason".to_string(), json!(reason));
            }
            if let Some(msg) = &self.localized_message {
                if let Ok(val) = serde_json::to_value(msg) {
                    data.insert("localizedMessage".to_string(), val);
                }
            }
            obj.insert("data".to_string(), Value::Object(data));
        }
        Value::Object(obj)
    }
}

pub struct RpcServer {
    platform: PlatformKind,
    built_in_profiles_count: usize,
    extensions: HashMap<String, ExtensionHandler>,
    emit: MessageEmitter,
    handshaken: bool,
    should_shutdown: bool,
    report_revision: u64,
    next_scan_seq: AtomicU64,
}

impl RpcServer {
    pub fn new(platform: PlatformKind, emit: MessageEmitter) -> Self {
        Self::with_extensions(platform, BTreeMap::new(), emit)
    }

    pub fn with_extensions(
        platform: PlatformKind,
        extensions: BTreeMap<String, ExtensionHandler>,
        emit: MessageEmitter,
    ) -> Self {
        let built_in_profiles_count = BuiltInCatalog::load_embedded()
            .map(|c| c.profiles_for(platform).len())
            .unwrap_or(0);
        let validated_extensions = extensions
            .into_iter()
            .filter(|(k, _)| k.starts_with("pro.") && k.len() > 4)
            .collect();
        Self {
            platform,
            built_in_profiles_count,
            extensions: validated_extensions,
            emit,
            handshaken: false,
            should_shutdown: false,
            report_revision: 0,
            next_scan_seq: AtomicU64::new(1),
        }
    }

    /// Processes a single NDJSON line. Returns `false` after `core.shutdown` completes.
    pub fn receive_line(&mut self, line: &str) -> bool {
        let payload: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                (self.emit)(error_envelope(Value::Null, &RpcError::parse_error()));
                return true;
            }
        };
        self.receive_payload(payload)
    }

    pub fn receive_payload(&mut self, payload: Value) -> bool {
        match payload {
            Value::Array(batch) => {
                if batch.is_empty() {
                    (self.emit)(error_envelope(Value::Null, &RpcError::invalid_request()));
                    return true;
                }
                let mut replies = Vec::with_capacity(batch.len());
                for item in batch {
                    if let Some(reply) = self.handle_single(item) {
                        replies.push(reply);
                    }
                }
                if !replies.is_empty() {
                    (self.emit)(Value::Array(replies));
                }
            }
            single => {
                let mut post_notifications = Vec::new();
                if let Some(reply) = self.handle_single_with_notifications(single, &mut post_notifications) {
                    (self.emit)(reply);
                }
                for note in post_notifications {
                    (self.emit)(note);
                }
            }
        }
        !self.should_shutdown
    }

    fn handle_single(&mut self, payload: Value) -> Option<Value> {
        let mut post_notifications = Vec::new();
        let reply = self.handle_single_with_notifications(payload, &mut post_notifications);
        for note in post_notifications {
            (self.emit)(note);
        }
        reply
    }

    fn handle_single_with_notifications(
        &mut self,
        payload: Value,
        post_notifications: &mut Vec<Value>,
    ) -> Option<Value> {
        let obj = match payload.as_object() {
            Some(o) => o,
            None => return Some(error_envelope(Value::Null, &RpcError::invalid_request())),
        };
        if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Some(error_envelope(Value::Null, &RpcError::invalid_request()));
        }
        let method = match obj.get("method").and_then(Value::as_str) {
            Some(m) => m,
            None => return Some(error_envelope(Value::Null, &RpcError::invalid_request())),
        };
        let id = match obj.get("id") {
            None => None,
            Some(v) if is_valid_request_id(v) => Some(v.clone()),
            Some(_) => return Some(error_envelope(Value::Null, &RpcError::invalid_request())),
        };

        if self.should_shutdown {
            return id.map(|id| error_envelope(id, &RpcError::invalid_request()));
        }

        let empty_params = Map::new();
        let params = match obj.get("params") {
            None => &empty_params,
            Some(Value::Object(map)) => map,
            Some(_) => return id.map(|id| error_envelope(id, &RpcError::invalid_params())),
        };

        match self.route(method, params, post_notifications) {
            Ok(result) => id.map(|id| result_envelope(id, result)),
            Err(err) => id.map(|id| error_envelope(id, &err)),
        }
    }

    fn route(
        &mut self,
        method: &str,
        params: &Map<String, Value>,
        post_notifications: &mut Vec<Value>,
    ) -> Result<Value, RpcError> {
        if method == "core.handshake" {
            reject_unknown_fields(params, &["protocolVersion", "clientVersion", "locale"])?;
            optional_string(params, "clientVersion")?;
            optional_string(params, "locale")?;
            let version = required_string(params, "protocolVersion")?;
            if !is_supported_protocol_version(version) {
                return Err(RpcError::version_mismatch());
            }
            self.handshaken = true;
            return Ok(json!({
                "protocolVersion": PROTOCOL_VERSION,
                "coreVersion": CORE_VERSION,
                "platform": self.platform.as_str(),
                "capabilities": CAPABILITIES,
            }));
        }

        if !self.handshaken {
            return Err(RpcError::version_mismatch());
        }

        match method {
            "core.ping" => Ok(json!({})),
            "core.shutdown" => {
                self.should_shutdown = true;
                Ok(json!({}))
            }
            // Phase 0 smoke-compatible stub; replaced by real ScanEngine in Phase 2.
            "scan.start" => {
                let seq = self.next_scan_seq.fetch_add(1, Ordering::Relaxed);
                let scan_id = format!("rust-phase0-scan-{seq}");
                self.report_revision += 1;
                post_notifications.push(json!({
                    "jsonrpc": "2.0",
                    "method": "scan.completed",
                    "params": {
                        "scanId": scan_id,
                        "status": "completed",
                        "reportRevision": self.report_revision,
                        "summary": {
                            "scannedAt": "1970-01-01T00:00:00Z",
                            "totalBuiltInProfilesCount": self.built_in_profiles_count,
                            "detectedBuiltInClientsCount": 0,
                            "skippedProtectedCount": 0,
                            "totalSizeBytes": 0,
                            "recommendedSizeBytes": 0,
                            "reviewSuggestedSizeBytes": 0,
                            "protectedSizeBytes": 0,
                            "totalDiskFootprintBytes": 0,
                            "totalItemCount": 0,
                            "totalRecommendedCount": 0,
                            "totalReviewSuggestedCount": 0,
                            "totalProtectedItemCount": 0
                        }
                    }
                }));
                Ok(json!({ "scanId": scan_id }))
            }
            _ => {
                if let Some(handler) = self.extensions.get(method) {
                    return handler(params, self.platform);
                }
                Err(RpcError::method_not_found())
            }
        }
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

fn reject_unknown_fields(params: &Map<String, Value>, allowed: &[&str]) -> Result<(), RpcError> {
    if params.keys().all(|k| allowed.contains(&k.as_str())) {
        Ok(())
    } else {
        Err(RpcError::invalid_params())
    }
}

fn required_string<'a>(params: &'a Map<String, Value>, key: &str) -> Result<&'a str, RpcError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(RpcError::invalid_params)
}

fn optional_string<'a>(
    params: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, RpcError> {
    match params.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(RpcError::invalid_params()),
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
