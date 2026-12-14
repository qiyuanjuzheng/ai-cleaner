use serde_json::{json, Map, Value};

use aicleaner_core::models::LocalizedMessage;
use aicleaner_core::storage::CoreStorageError;

use crate::wire;

/// Structured JSON-RPC 2.0 error matching Swift `RPCError` (`RPCValue.swift`).
#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
    pub name: Option<String>,
    pub reason: Option<String>,
    pub localized_message: Option<LocalizedMessage>,
}

impl RpcError {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            name: None,
            reason: None,
            localized_message: None,
        }
    }

    pub fn with_data(
        code: i32,
        message: impl Into<String>,
        name: Option<&str>,
        reason: Option<String>,
        localized_message: Option<LocalizedMessage>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            name: name.map(str::to_string),
            reason,
            localized_message,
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
        Self::with_data(
            -32000,
            "Protocol version mismatch",
            Some("PROTOCOL_VERSION_MISMATCH"),
            None,
            None,
        )
    }

    pub fn scan_in_progress() -> Self {
        Self::with_data(
            -32001,
            "Scan already running",
            Some("SCAN_IN_PROGRESS"),
            None,
            None,
        )
    }

    pub fn scan_not_found() -> Self {
        Self::with_data(
            -32002,
            "Scan not found",
            Some("SCAN_NOT_FOUND"),
            None,
            None,
        )
    }

    pub fn scan_not_ready() -> Self {
        Self::with_data(
            -32003,
            "Scan not ready",
            Some("SCAN_NOT_READY"),
            None,
            None,
        )
    }

    pub fn risk_confirmation() -> Self {
        Self::with_data(
            -32005,
            "Risk confirmation required",
            Some("RISK_CONFIRMATION_REQUIRED"),
            None,
            None,
        )
    }

    pub fn invalid_confirmation() -> Self {
        Self::with_data(
            -32006,
            "Preview confirmation expired",
            Some("CONFIRMATION_TOKEN_INVALID"),
            None,
            None,
        )
    }

    pub fn safety_blocked(
        reason: impl Into<String>,
        localized_message: Option<LocalizedMessage>,
    ) -> Self {
        Self::with_data(
            -32010,
            "Safety check blocked the item",
            Some("SAFETY_BLOCKED"),
            Some(reason.into()),
            localized_message,
        )
    }

    pub fn invalid_path(
        reason: Option<String>,
        localized_message: Option<LocalizedMessage>,
    ) -> Self {
        Self::with_data(
            -32011,
            "Invalid path",
            Some("INVALID_PATH"),
            reason,
            localized_message,
        )
    }

    pub fn from_storage_error(err: &CoreStorageError) -> Self {
        match err {
            CoreStorageError::CorruptFile { .. } => Self::with_data(
                -32021,
                "Storage data is corrupt",
                Some("STORAGE_CORRUPT"),
                Some(err.to_string()),
                None,
            ),
            _ => Self::with_data(
                -32020,
                "Storage error",
                Some("STORAGE_IO_ERROR"),
                Some(err.to_string()),
                None,
            ),
        }
    }

    pub fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("code".to_string(), json!(self.code));
        obj.insert("message".to_string(), json!(self.message));

        let mut data = Map::new();
        if let Some(ref name) = self.name {
            data.insert("name".to_string(), json!(name));
        }
        if let Some(ref reason) = self.reason {
            data.insert("reason".to_string(), json!(reason));
        }
        if let Some(ref msg) = self.localized_message {
            data.insert("localizedMessage".to_string(), wire::localized_message(msg));
        }
        if !data.is_empty() {
            obj.insert("data".to_string(), Value::Object(data));
        }
        Value::Object(obj)
    }
}
