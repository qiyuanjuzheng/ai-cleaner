use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Structured additive localization payload mirroring Swift `LocalizedMessage`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalizedMessage {
    pub key: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, LocalizedParam>,
}

impl LocalizedMessage {
    pub fn new(key: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            params: BTreeMap::new(),
        }
    }

    pub fn with_params(
        key: impl Into<String>,
        params: BTreeMap<String, LocalizedParam>,
    ) -> Self {
        Self {
            key: key.into(),
            params,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalizedParam {
    String(String),
    Int(i64),
    Message(Box<LocalizedMessage>),
}
