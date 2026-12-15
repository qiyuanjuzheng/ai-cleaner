pub mod executor;
pub mod install_catalog;
pub mod models;
pub mod planner;
pub mod runner;
pub mod windows_registry;

pub use executor::UninstallExecutor;
pub use install_catalog::{
    is_valid_package_name, BrewPackageKind, ClientInstallSpec, InstallAppSpec, InstallBinarySpec,
    InstallDataRootSpec, InstallPackageSpec, InstallResidueSpec, InstallRuleCatalog,
    PackageManagerKind, UninstallTier,
};
pub use models::{
    ClientInstallStatus, FileIdentityToken, RunningCheck, TrashedUninstallRecord, UninstallBlocker,
    UninstallEntry, UninstallEntryKind, UninstallError, UninstallFailure, UninstallPackageOutcome,
    UninstallPlan, UninstallResult, UninstallSkippedEntry,
};
pub use planner::UninstallPlanner;
pub use runner::{
    PackageInstallState, PackageManagerRunner, PackageStepOutcome, PackageUninstallStep,
    RunningProcessListing, RunningProcessMatcher, SystemRunningProcessLister,
};
pub use windows_registry::{
    is_valid_windows_uninstaller_step, SystemWindowsUninstallRegistry,
    SystemWindowsUninstallerRunner, WindowsUninstallRegistryEntry,
    WindowsUninstallRegistryListing, WindowsUninstallerOutcome, WindowsUninstallerRunning,
    WindowsUninstallerStep,
};
