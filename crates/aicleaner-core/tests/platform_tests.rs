use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use aicleaner_core::platform::{
    DataDirectoryLock, FileKind, HostPlatformAdapter, PathPlaceholder, PlatformAdapter,
    PlatformFileError, PlatformKind, PlatformPath, Principal, SandboxPlatformAdapter, TrashOutcome,
};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aicl-rust-{prefix}-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &PathBuf {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn host_platform_adapter_reports_valid_host_metadata() {
    let host = HostPlatformAdapter::new();
    assert!(HostPlatformAdapter::processor_count() >= 1);
    assert!(host.home_directory().is_absolute());
    assert!(host.temporary_roots().user.is_absolute());
    assert!(host.resolve(PathPlaceholder::Home).is_some());
    assert!(host.resolve(PathPlaceholder::Tmp).is_some());

    let cap = host
        .disk_capacity(&host.home_directory())
        .expect("disk capacity for home");
    assert!(cap.total > 0);
    assert!(cap.available >= 0);

    match host.platform() {
        PlatformKind::Macos | PlatformKind::Linux => {
            assert!(matches!(host.current_principal(), Principal::Uid(_)));
        }
        PlatformKind::Windows => {
            assert!(matches!(host.current_principal(), Principal::Sid(ref s) if !s.is_empty()));
        }
    }
}

#[test]
fn identity_read_only_stream_and_directory_listing_respect_no_follow() {
    let host = HostPlatformAdapter::new();
    let dir = TempDirGuard::new("identity");
    let file = dir.path().join("sample.txt");
    let sub = dir.path().join("sub");
    std::fs::write(&file, b"hello-rust-core").unwrap();
    std::fs::create_dir_all(&sub).unwrap();

    let file_id = host.identity(&file).expect("file identity");
    assert_eq!(file_id.kind, FileKind::Regular);
    assert_eq!(file_id.size, 15);
    assert!(file_id.file_id != 0 || file_id.file_id_high != 0);

    let sub_id = host.identity(&sub).expect("dir identity");
    assert_eq!(sub_id.kind, FileKind::Directory);

    let missing = dir.path().join("nope");
    assert!(matches!(
        host.identity(&missing),
        Err(PlatformFileError::NotFound(_))
    ));

    // Read-only stream reads & seeks regular files, refuses directories.
    let mut reader = host
        .open_read_only_regular_file(&file)
        .expect("open regular file");
    assert_eq!(reader.read_up_to(5).as_deref(), Some(b"hello".as_slice()));
    assert_eq!(reader.seek_to_end(), Some(15));
    assert!(reader.seek_to_offset(6));
    assert_eq!(
        reader.read_up_to(32).as_deref(),
        Some(b"rust-core".as_slice())
    );
    assert!(host.open_read_only_regular_file(&sub).is_none());

    // Directory listing returns direct children without '.' or '..'.
    let mut names: Vec<String> = host
        .contents_of_directory(dir.path())
        .expect("list dir")
        .into_iter()
        .map(|p| PlatformPath::last_path_component(&PlatformPath::file_system_path(&p)))
        .collect();
    names.sort();
    assert_eq!(names, vec!["sample.txt", "sub"]);

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let link = dir.path().join("link.txt");
        symlink(&file, &link).unwrap();
        let link_id = host.identity(&link).expect("symlink identity");
        assert_eq!(link_id.kind, FileKind::Symlink);
        assert!(host.open_read_only_regular_file(&link).is_none());
        assert!(host.read_link(&link).is_some());

        let dir_link = dir.path().join("sub_link");
        symlink(&sub, &dir_link).unwrap();
        assert!(host.contents_of_directory(&dir_link).is_err());
    }
}

#[test]
fn data_directory_lock_enforces_exclusivity_and_releases_on_drop() {
    let dir = TempDirGuard::new("lock");
    let first = DataDirectoryLock::acquire(dir.path()).expect("first lock succeeds");
    assert!(
        DataDirectoryLock::acquire(dir.path()).is_err(),
        "second concurrent lock must fail"
    );
    drop(first);
    let second = DataDirectoryLock::acquire(dir.path()).expect("lock re-acquires after drop");
    drop(second);
}

#[test]
fn sandbox_platform_adapter_supports_overrides_and_mock_trash() {
    let dir = TempDirGuard::new("sandbox");
    let mock_trash = dir.path().join("MockTrash");
    let target = dir.path().join("cache.dat");
    std::fs::write(&target, b"1234").unwrap();

    let mut sandbox = SandboxPlatformAdapter::new(dir.path().clone()).with_platform(PlatformKind::Windows);
    sandbox.mock_trash_directory = Some(mock_trash.clone());
    assert_eq!(sandbox.platform(), PlatformKind::Windows);
    assert!(sandbox.paths_are_case_insensitive());
    assert_eq!(
        sandbox.resolve(PathPlaceholder::AppData),
        Some(dir.path().join("AppData/Roaming"))
    );

    let TrashOutcome::Trashed { location } = sandbox.move_to_trash(&target).expect("mock trash");
    assert!(!target.exists());
    let dest = location.expect("trashed location");
    assert!(dest.starts_with(&mock_trash));
    assert!(dest.exists());
}

#[cfg(target_os = "macos")]
#[test]
fn macos_move_to_trash_moves_temp_file_into_system_trash() {
    let host = HostPlatformAdapter::new();
    let dir = TempDirGuard::new("macos-trash");
    let file = dir.path().join("trash-me.txt");
    std::fs::write(&file, b"trash-test").unwrap();

    let TrashOutcome::Trashed { location } = host.move_to_trash(&file).expect("trash on macOS");
    assert!(!file.exists());
    if let Some(dest) = location {
        assert!(dest.exists());
        let _ = std::fs::remove_file(&dest);
    }
}
