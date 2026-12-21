pub mod client_pack_store;
pub mod exclusions;
pub mod history;
pub mod io;
pub mod project_protection;
pub mod repo_roots;
pub mod settings;

pub use client_pack_store::{
    ClientPackStore, ClientPackValidation, DeclaredInventorySource, DroppedPluginRule,
    InstalledPluginSnapshot, McpConfigFormat, PluginKind, PluginLoadStatus, PluginLocaleBundle,
    PluginLocaleRuleCopy, PluginStateFile, PluginStateRecord, PluginTrustTier,
};
pub use exclusions::{ExcludedItemMatcher, ExcludedItemRecord, ExcludedItemStore};
pub use history::{
    CategoryCleanupDelta, CleanupHistoryAnalytics, CleanupHistoryRecord, CleanupHistoryStore,
    CleanupHistorySummary, CleanupOperationKind, CleanupTrendMetricMode, CleanupTrendPoint,
    CleanupTrendRange, ClientCleanupDelta, ClientSavingsSummary,
};
pub use io::{CoreStorageError, CoreStorageIO};
pub use project_protection::ProjectProtectionStore;
pub use repo_roots::{RepoRoot, RepoRootError, RepoRootStore};
pub use settings::{
    AppearanceMode, LanguagePreference, SettingsPatch, SettingsStore, SidecarSettings, ThemeId,
};
