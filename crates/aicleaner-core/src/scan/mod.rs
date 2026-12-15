pub mod activity_guard;
pub mod disk;
pub mod engine;
pub mod progress;
pub mod project;
pub mod query;
pub mod report;
pub mod selection;
pub mod session_adapters;
pub mod session_metadata;
pub mod sizer;
pub mod temp_scanner;
pub mod worktree;

pub use activity_guard::{
    session_activity_reason_key, MarkerRecencyActivityDetector, SessionActivityGuard,
    SessionActivityVerdict,
};
pub use disk::{DiskUsageSnapshot, StartupDiskCapacityReader};
pub use engine::{
    NoopWorktreeScanHook, RepoWorktreeScanResult, ScanEngine, ScanPerforming, ScanRequest,
    WorktreeScanHook,
};
pub use progress::{
    ScanClientDetectionState, ScanProgressClient, ScanProgressEmitter, ScanProgressEvent,
    ScanProgressHandler, ScanStage,
};
pub use project::{
    ProjectLocationMatcher, ProjectSessionCatalog, ProjectSpaceID, ProjectSpaceIndex,
    ProjectSpaceItemKind, ProjectSpaceKind, ProjectSpaceMetadata, ProjectSpaceProtectionState,
    ProjectSpaceResolution, ProjectSpaceSummary, SessionProject, SessionProjectID,
};
pub use query::{
    ScanItemAge, ScanItemBucketSection, ScanItemBuckets, ScanItemFilter, ScanItemGroupBy,
    ScanItemProjectBucketSection, ScanItemProjectBuckets, ScanItemSort, REPO_WORKTREE_BADGE_KEY,
};
pub use report::{ClientScanSummary, ScanReport, TrashedItemMatcher};
pub use selection::{
    CleanupSelectionClientGroup, CleanupSelectionSummary, SafeBucketSummary, ScanItemSelection,
    SelectionToggle,
};
pub use session_metadata::{
    ClientSessionIndex, SessionItemMetadata, SessionMetadataReader, SessionPreview, SessionRecord,
};
pub use sizer::{DirectorySizer, InspectOptions, PathInspectionResult};
pub use temp_scanner::{OwnerResolverFn, TempDirectoryScanResult, TempDirectoryScanner};
pub use worktree::{
    DefaultWorktreeCleanupHook, DefaultWorktreeScanHook, GitWorktreeService, RepoWorktreeScanner,
};
