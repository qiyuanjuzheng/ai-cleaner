pub mod dev_cache;
pub mod inventory;
pub mod models;
pub mod platform;
pub mod plugins;
pub mod process;
pub mod readers;
pub mod rules;
pub mod safety;
pub mod scan;
pub mod storage;
pub mod uninstall;
pub mod utilities;

/// Build-time core version string (mirrors `aicl_core_build_version()`).
pub const CORE_VERSION: &str = match option_env!("AI_CLEANER_CORE_VERSION") {
    Some(v) => v,
    None => "dev",
};
