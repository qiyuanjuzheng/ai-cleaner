pub mod guard;
pub mod policy;
pub mod snapshot;
pub mod temp_lock;
pub mod trash_cleaner;

pub use guard::{SafetyDecision, SafetyGuard};
pub use policy::{PlatformSafetyPolicy, PolicyViolation};
pub use snapshot::{FileCleanupSnapshot, FileCleanupSnapshotBuilder, SnapshotChangeDetail};
pub use temp_lock::TempLockPolicy;
pub use trash_cleaner::{
    PlatformTrashPerformer, SystemTrashPerformer, TrashCleaner, TrashOptions, TrashPerforming,
    WorktreeCleanupHook, WorktreePreTrashOutcome,
};
