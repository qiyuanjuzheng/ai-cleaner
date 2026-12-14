pub mod models;
pub mod platform;
pub mod rules;

/// Build-time core version string (mirrors `aicl_core_build_version()`).
pub const CORE_VERSION: &str = match option_env!("AI_CLEANER_CORE_VERSION") {
    Some(v) => v,
    None => "dev",
};
