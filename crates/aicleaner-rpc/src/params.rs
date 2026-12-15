use std::collections::HashSet;
use std::hash::Hash;
use std::path::PathBuf;

use serde_json::{Map, Value};

use aicleaner_core::models::{CleanupRecommendation, ScanCategory};
use aicleaner_core::platform::{PlatformKind, PlatformPath};
use aicleaner_core::scan::{ScanItemAge, ScanItemGroupBy, ScanItemSort};

use crate::error::RpcError;

pub fn reject_unknown_fields(params: &Map<String, Value>, allowed: &[&str]) -> Result<(), RpcError> {
    if params.keys().all(|k| allowed.contains(&k.as_str())) {
        Ok(())
    } else {
        Err(RpcError::invalid_params())
    }
}

pub fn validate_query_objects(params: &Map<String, Value>) -> Result<(), RpcError> {
    if let Some(value) = params.get("scope") {
        if !value.is_null() {
            let scope = value.as_object().ok_or_else(RpcError::invalid_params)?;
            reject_unknown_fields(scope, &["kind", "clientId", "projectId"])?;
        }
    }
    if let Some(value) = params.get("filter") {
        if !value.is_null() {
            let filter = value.as_object().ok_or_else(RpcError::invalid_params)?;
            reject_unknown_fields(
                filter,
                &[
                    "search",
                    "category",
                    "recommendation",
                    "age",
                    "matchingRuleIds",
                    "matchingClientIds",
                    "matchingCategories",
                    "matchingRecommendations",
                    "matchRecentlyModified",
                ],
            )?;
        }
    }
    Ok(())
}

pub fn required_string<'a>(params: &'a Map<String, Value>, key: &str) -> Result<&'a str, RpcError> {
    match params.get(key).and_then(Value::as_str) {
        Some(s) if !s.is_empty() => Ok(s),
        _ => Err(RpcError::invalid_params()),
    }
}

pub fn optional_string<'a>(
    params: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(RpcError::invalid_params()),
    }
}

pub fn optional_i64(params: &Map<String, Value>, key: &str) -> Result<Option<i64>, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => n.as_i64().map(Some).ok_or_else(RpcError::invalid_params),
        Some(_) => Err(RpcError::invalid_params()),
    }
}

pub fn optional_bool(params: &Map<String, Value>, key: &str) -> Result<Option<bool>, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(RpcError::invalid_params()),
    }
}

pub fn required_ids(params: &Map<String, Value>, key: &str) -> Result<Vec<String>, RpcError> {
    let arr = params
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(RpcError::invalid_params)?;
    if arr.len() > 500 {
        return Err(RpcError::invalid_params());
    }
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        match item.as_str() {
            Some(s) if !s.is_empty() => out.push(s.to_string()),
            _ => return Err(RpcError::invalid_params()),
        }
    }
    Ok(out)
}

/// Validates and canonicalizes a standard 36-char RFC 4122 UUID string to uppercase (matching Swift `UUID(uuidString:)?.uuidString`).
pub fn required_uuid(params: &Map<String, Value>, key: &str) -> Result<String, RpcError> {
    let raw = required_string(params, key)?;
    canonicalize_uuid(raw).ok_or_else(RpcError::invalid_params)
}

pub fn canonicalize_uuid(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    if bytes.len() != 36 {
        return None;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return None;
            }
        } else if !b.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(raw.to_ascii_uppercase())
}

pub fn directory_path(
    params: &Map<String, Value>,
    platform: PlatformKind,
) -> Result<PathBuf, RpcError> {
    let path = required_string(params, "path")?;
    let normalized = PlatformPath::normalize(path);
    let is_absolute = if platform == PlatformKind::Windows {
        normalized.starts_with("//")
            || (path.len() > 2 && PlatformPath::has_windows_drive_prefix(&normalized))
    } else {
        path.starts_with('/')
    };
    if !is_absolute || path.contains('\0') {
        return Err(RpcError::invalid_path(None, None));
    }
    Ok(PathBuf::from(path))
}

pub fn optional_string_set(
    params: &Map<String, Value>,
    key: &str,
) -> Result<HashSet<String>, RpcError> {
    let Some(value) = params.get(key) else {
        return Ok(HashSet::new());
    };
    if value.is_null() {
        return Ok(HashSet::new());
    }
    let arr = value.as_array().ok_or_else(RpcError::invalid_params)?;
    if arr.len() > 1000 {
        return Err(RpcError::invalid_params());
    }
    let mut set = HashSet::with_capacity(arr.len());
    for item in arr {
        match item.as_str() {
            Some(s) if !s.is_empty() => {
                set.insert(s.to_string());
            }
            _ => return Err(RpcError::invalid_params()),
        }
    }
    Ok(set)
}

pub trait ParseWireEnum: Sized + Copy + Eq + Hash {
    fn from_wire(raw: &str) -> Option<Self>;
}

impl ParseWireEnum for ScanCategory {
    fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "sessions" => Some(Self::Sessions),
            "cache" => Some(Self::Cache),
            "temporary" => Some(Self::Temporary),
            "logs" => Some(Self::Logs),
            "custom" => Some(Self::Custom),
            "protectedData" => Some(Self::ProtectedData),
            _ => None,
        }
    }
}

impl ParseWireEnum for CleanupRecommendation {
    fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "recommended" => Some(Self::Recommended),
            "reviewSuggested" => Some(Self::ReviewSuggested),
            "notRecommended" => Some(Self::NotRecommended),
            _ => None,
        }
    }
}

impl ParseWireEnum for ScanItemAge {
    fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "all" => Some(Self::All),
            "olderThan7Days" => Some(Self::OlderThan7Days),
            "olderThan30Days" => Some(Self::OlderThan30Days),
            "olderThan90Days" => Some(Self::OlderThan90Days),
            _ => None,
        }
    }
}

impl ParseWireEnum for ScanItemSort {
    fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "sizeDesc" => Some(Self::SizeDescending),
            "sizeAsc" => Some(Self::SizeAscending),
            "modifiedDesc" => Some(Self::ModifiedDescending),
            "modifiedAsc" => Some(Self::ModifiedAscending),
            "nameAsc" => Some(Self::NameAscending),
            _ => None,
        }
    }
}

impl ParseWireEnum for ScanItemGroupBy {
    fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "recommendation" => Some(Self::Recommendation),
            "project" => Some(Self::Project),
            _ => None,
        }
    }
}

pub fn optional_enum<T: ParseWireEnum>(
    params: &Map<String, Value>,
    key: &str,
) -> Result<Option<T>, RpcError> {
    let Some(raw) = optional_string(params, key)? else {
        return Ok(None);
    };
    T::from_wire(raw).map(Some).ok_or_else(RpcError::invalid_params)
}

pub fn optional_enum_set<T: ParseWireEnum>(
    params: &Map<String, Value>,
    key: &str,
) -> Result<HashSet<T>, RpcError> {
    let Some(value) = params.get(key) else {
        return Ok(HashSet::new());
    };
    if value.is_null() {
        return Ok(HashSet::new());
    }
    let arr = value.as_array().ok_or_else(RpcError::invalid_params)?;
    if arr.len() > 64 {
        return Err(RpcError::invalid_params());
    }
    let mut set = HashSet::with_capacity(arr.len());
    for item in arr {
        let raw = item.as_str().ok_or_else(RpcError::invalid_params)?;
        let decoded = T::from_wire(raw).ok_or_else(RpcError::invalid_params)?;
        set.insert(decoded);
    }
    Ok(set)
}
