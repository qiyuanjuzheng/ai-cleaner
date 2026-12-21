use std::ffi::{CStr, CString, OsStr};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr;

use super::{
    DiskCapacity, FileIdentity, FileKind, FileTimestamp, HostPlatformAdapter, PathPlaceholder,
    PlatformAdapter, PlatformFileError, PlatformKind, PlatformPath, Principal, ReadOnlyFileReader,
    TemporaryRoots, TrashError, TrashOutcome,
};

fn path_to_cstring(path: &Path) -> Option<CString> {
    CString::new(path.as_os_str().as_bytes()).ok()
}

fn posix_mode_to_kind(mode: libc::mode_t) -> FileKind {
    match mode & libc::S_IFMT {
        libc::S_IFREG => FileKind::Regular,
        libc::S_IFDIR => FileKind::Directory,
        libc::S_IFLNK => FileKind::Symlink,
        libc::S_IFIFO => FileKind::Fifo,
        libc::S_IFSOCK => FileKind::Socket,
        libc::S_IFCHR | libc::S_IFBLK => FileKind::Device,
        _ => FileKind::Other,
    }
}

fn map_errno(path: &Path, err: i32) -> PlatformFileError {
    let p = PlatformPath::file_system_path(path);
    match err {
        libc::ENOENT | libc::ENOTDIR => PlatformFileError::NotFound(p),
        libc::EACCES | libc::EPERM => PlatformFileError::AccessDenied(p),
        code => PlatformFileError::IoError { path: p, code },
    }
}

pub fn processor_count() -> usize {
    let n = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
    if n > 0 {
        n as usize
    } else {
        1
    }
}

pub fn is_executable_file(path: &Path) -> bool {
    let Some(c_path) = path_to_cstring(path) else {
        return false;
    };
    unsafe {
        let mut st: libc::stat = std::mem::zeroed();
        if libc::stat(c_path.as_ptr(), &mut st) != 0 {
            return false;
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            return false;
        }
        libc::access(c_path.as_ptr(), libc::X_OK) == 0
    }
}

pub fn current_principal() -> Principal {
    Principal::Uid(unsafe { libc::getuid() })
}

pub fn home_directory() -> PathBuf {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home);
        }
    }
    unsafe {
        let mut pwd: libc::passwd = std::mem::zeroed();
        let mut result: *mut libc::passwd = ptr::null_mut();
        let mut buf = vec![0 as libc::c_char; 4096];
        let rc = libc::getpwuid_r(
            libc::getuid(),
            &mut pwd,
            buf.as_mut_ptr(),
            buf.len(),
            &mut result,
        );
        if rc == 0 && !result.is_null() && !pwd.pw_dir.is_null() {
            let dir = CStr::from_ptr(pwd.pw_dir);
            return PathBuf::from(OsStr::from_bytes(dir.to_bytes()));
        }
    }
    PathBuf::from("/")
}

pub fn resolve_placeholder(
    adapter: &HostPlatformAdapter,
    placeholder: PathPlaceholder,
) -> Option<PathBuf> {
    let home = adapter.home_directory();
    match (adapter.platform(), placeholder) {
        (_, PathPlaceholder::Home) => Some(home),
        (_, PathPlaceholder::Tmp) => Some(adapter.temporary_roots().user),
        (PlatformKind::Macos, PathPlaceholder::AppSupport) => {
            Some(home.join("Library/Application Support"))
        }
        (PlatformKind::Macos, PathPlaceholder::Caches) => Some(home.join("Library/Caches")),
        (PlatformKind::Macos, PathPlaceholder::Logs) => Some(home.join("Library/Logs")),
        (PlatformKind::Macos, PathPlaceholder::Applications) => Some(PathBuf::from("/Applications")),
        (PlatformKind::Linux, PathPlaceholder::XdgConfig) => {
            Some(xdg_path(&home, "XDG_CONFIG_HOME", ".config"))
        }
        (PlatformKind::Linux, PathPlaceholder::XdgCache) => {
            Some(xdg_path(&home, "XDG_CACHE_HOME", ".cache"))
        }
        (PlatformKind::Linux, PathPlaceholder::XdgData) => {
            Some(xdg_path(&home, "XDG_DATA_HOME", ".local/share"))
        }
        _ => None,
    }
}

fn xdg_path(home: &Path, var: &str, fallback: &str) -> PathBuf {
    if let Ok(val) = std::env::var(var) {
        if val.starts_with('/') {
            return PathBuf::from(val);
        }
    }
    home.join(fallback)
}

pub fn temporary_roots() -> TemporaryRoots {
    #[cfg(target_os = "macos")]
    {
        let user = darwin_user_temp_dir().unwrap_or_else(|| {
            std::env::var("TMPDIR")
                .ok()
                .filter(|v| v.starts_with('/'))
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/tmp"))
        });
        TemporaryRoots {
            shared: Some(PathBuf::from("/private/tmp")),
            user,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let user = std::env::var("TMPDIR")
            .ok()
            .filter(|v| v.starts_with('/'))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/tmp"));
        TemporaryRoots {
            shared: Some(PathBuf::from("/tmp")),
            user,
        }
    }
}

#[cfg(target_os = "macos")]
fn darwin_user_temp_dir() -> Option<PathBuf> {
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    let len = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buf.as_mut_ptr() as *mut libc::c_char,
            buf.len(),
        )
    };
    if len == 0 || len > buf.len() || buf[0] == 0 {
        return None;
    }
    let nul = buf.iter().position(|&b| b == 0).unwrap_or(len - 1);
    Some(PathBuf::from(OsStr::from_bytes(&buf[..nul])))
}

pub fn file_identity(path: &Path) -> Result<FileIdentity, PlatformFileError> {
    let c_path = path_to_cstring(path).ok_or_else(|| PlatformFileError::IoError {
        path: PlatformPath::file_system_path(path),
        code: libc::EINVAL,
    })?;

    #[cfg(target_os = "linux")]
    {
        if let Some(res) = try_linux_statx(path, &c_path) {
            return res;
        }
    }

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::lstat(c_path.as_ptr(), &mut st) };
    if rc != 0 {
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        return Err(map_errno(path, err));
    }

    #[cfg(target_os = "macos")]
    let (modified, changed, created) = (
        FileTimestamp::new(st.st_mtime as i64, st.st_mtime_nsec as i32),
        Some(FileTimestamp::new(
            st.st_ctime as i64,
            st.st_ctime_nsec as i32,
        )),
        Some(FileTimestamp::new(
            st.st_birthtime as i64,
            st.st_birthtime_nsec as i32,
        )),
    );

    #[cfg(not(target_os = "macos"))]
    let (modified, changed, created) = (
        FileTimestamp::new(st.st_mtime as i64, st.st_mtime_nsec as i32),
        Some(FileTimestamp::new(
            st.st_ctime as i64,
            st.st_ctime_nsec as i32,
        )),
        None,
    );

    Ok(FileIdentity {
        kind: posix_mode_to_kind(st.st_mode),
        owner: Some(Principal::Uid(st.st_uid)),
        volume_id: st.st_dev as u64,
        file_id: st.st_ino as u64,
        file_id_high: 0,
        size: st.st_size as i64,
        modified_timestamp: modified,
        changed_timestamp: changed,
        created_timestamp: created,
        is_hidden_or_system: false,
        link_count: Some(st.st_nlink as u32),
    })
}

#[cfg(target_os = "linux")]
fn try_linux_statx(
    path: &Path,
    c_path: &CString,
) -> Option<Result<FileIdentity, PlatformFileError>> {
    let mut stx: libc::statx = unsafe { std::mem::zeroed() };
    let mask = libc::STATX_BASIC_STATS | libc::STATX_BTIME;
    let ret = unsafe {
        libc::syscall(
            libc::SYS_statx,
            libc::AT_FDCWD,
            c_path.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
            mask,
            &mut stx as *mut libc::statx,
        )
    };
    if ret == 0 {
        let dev = libc::makedev(stx.stx_dev_major, stx.stx_dev_minor) as u64;
        let created = if (stx.stx_mask & libc::STATX_BTIME) != 0 {
            Some(FileTimestamp::new(
                stx.stx_btime.tv_sec,
                stx.stx_btime.tv_nsec as i32,
            ))
        } else {
            None
        };
        let link_count = if (stx.stx_mask & libc::STATX_NLINK) != 0 {
            Some(stx.stx_nlink)
        } else {
            None
        };
        return Some(Ok(FileIdentity {
            kind: posix_mode_to_kind(stx.stx_mode as libc::mode_t),
            owner: Some(Principal::Uid(stx.stx_uid)),
            volume_id: dev,
            file_id: stx.stx_ino,
            file_id_high: 0,
            size: stx.stx_size as i64,
            modified_timestamp: FileTimestamp::new(
                stx.stx_mtime.tv_sec,
                stx.stx_mtime.tv_nsec as i32,
            ),
            changed_timestamp: Some(FileTimestamp::new(
                stx.stx_ctime.tv_sec,
                stx.stx_ctime.tv_nsec as i32,
            )),
            created_timestamp: created,
            is_hidden_or_system: false,
            link_count,
        }));
    }
    let err = std::io::Error::last_os_error()
        .raw_os_error()
        .unwrap_or(libc::ENOSYS);
    if err == libc::ENOSYS || err == libc::EPERM || err == libc::EINVAL {
        return None;
    }
    Some(Err(map_errno(path, err)))
}

pub fn disk_capacity(path: &Path) -> Option<DiskCapacity> {
    let c_path = path_to_cstring(path)?;
    let mut vfs: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut vfs) } != 0 {
        return None;
    }
    let unit = if vfs.f_frsize > 0 {
        vfs.f_frsize as u128
    } else {
        vfs.f_bsize as u128
    };
    let total = (vfs.f_blocks as u128).saturating_mul(unit).min(i64::MAX as u128) as i64;
    let avail = (vfs.f_bavail as u128).saturating_mul(unit).min(i64::MAX as u128) as i64;
    Some(DiskCapacity {
        total,
        available: avail,
    })
}

pub fn has_active_file_lock(path: &Path) -> bool {
    let Some(c_path) = path_to_cstring(path) else {
        return false;
    };
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return false;
    }

    let locked = unsafe {
        let mut fl: libc::flock = std::mem::zeroed();
        fl.l_type = libc::F_WRLCK as i16;
        fl.l_whence = libc::SEEK_SET as i16;
        fl.l_start = 0;
        fl.l_len = 0;
        if libc::fcntl(fd, libc::F_GETLK, &mut fl) == 0 && fl.l_type != libc::F_UNLCK as i16 {
            true
        } else if libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) != 0 {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            err == libc::EWOULDBLOCK || err == libc::EAGAIN
        } else {
            let _ = libc::flock(fd, libc::LOCK_UN);
            false
        }
    };
    unsafe {
        libc::close(fd);
    }
    locked
}

pub fn resolve_real_path(path: &Path) -> Option<PathBuf> {
    let c_path = path_to_cstring(path)?;
    let resolved = unsafe { libc::realpath(c_path.as_ptr(), ptr::null_mut()) };
    if resolved.is_null() {
        return None;
    }
    let out = unsafe {
        let bytes = CStr::from_ptr(resolved).to_bytes().to_vec();
        libc::free(resolved as *mut libc::c_void);
        PathBuf::from(OsStr::from_bytes(&bytes))
    };
    Some(out)
}

pub fn read_link(path: &Path) -> Option<String> {
    let c_path = path_to_cstring(path)?;
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    let n = unsafe {
        libc::readlink(
            c_path.as_ptr(),
            buf.as_mut_ptr() as *mut libc::c_char,
            buf.len(),
        )
    };
    if n < 0 || (n as usize) >= buf.len() {
        return None;
    }
    buf.truncate(n as usize);
    String::from_utf8(buf).ok()
}

pub fn volume_is_case_sensitive(path: &Path) -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        let c_path = path_to_cstring(path)?;
        let val = unsafe { libc::pathconf(c_path.as_ptr(), libc::_PC_CASE_SENSITIVE) };
        match val {
            1 => Some(true),
            0 => Some(false),
            _ => None,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Some(true)
    }
}

pub fn list_directory(path: &Path) -> Result<Vec<PathBuf>, PlatformFileError> {
    let c_path = path_to_cstring(path).ok_or_else(|| PlatformFileError::IoError {
        path: PlatformPath::file_system_path(path),
        code: libc::EINVAL,
    })?;
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        return Err(map_errno(path, err));
    }
    let dir = unsafe { libc::fdopendir(fd) };
    if dir.is_null() {
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        unsafe {
            libc::close(fd);
        }
        return Err(map_errno(path, err));
    }

    let mut entries = Vec::new();
    let read_err;
    loop {
        clear_errno();
        let entry = unsafe { libc::readdir(dir) };
        if entry.is_null() {
            read_err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            break;
        }
        let name_bytes = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()).to_bytes() };
        if name_bytes == b"." || name_bytes == b".." {
            continue;
        }
        entries.push(path.join(OsStr::from_bytes(name_bytes)));
    }
    unsafe {
        libc::closedir(dir);
    }
    if read_err != 0 {
        return Err(map_errno(path, read_err));
    }
    Ok(entries)
}

#[cfg(target_os = "macos")]
fn clear_errno() {
    unsafe {
        *libc::__error() = 0;
    }
}

#[cfg(target_os = "linux")]
fn clear_errno() {
    unsafe {
        *libc::__errno_location() = 0;
    }
}

struct PosixReadOnlyFile {
    fd: libc::c_int,
}

impl Drop for PosixReadOnlyFile {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe {
                libc::close(self.fd);
            }
            self.fd = -1;
        }
    }
}

impl ReadOnlyFileReader for PosixReadOnlyFile {
    fn read_up_to(&mut self, count: usize) -> Option<Vec<u8>> {
        if self.fd < 0 || count == 0 {
            return None;
        }
        let mut buf = vec![0u8; count];
        let mut total = 0usize;
        while total < count {
            let n = unsafe {
                libc::read(
                    self.fd,
                    buf[total..].as_mut_ptr() as *mut libc::c_void,
                    count - total,
                )
            };
            if n < 0 {
                let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
                if err == libc::EINTR {
                    continue;
                }
                if total == 0 {
                    return None;
                }
                break;
            }
            if n == 0 {
                break;
            }
            total += n as usize;
        }
        if total == 0 {
            return None;
        }
        buf.truncate(total);
        Some(buf)
    }

    fn seek_to_end(&mut self) -> Option<u64> {
        if self.fd < 0 {
            return None;
        }
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(self.fd, &mut st) } != 0 || st.st_size < 0 {
            return None;
        }
        let size = st.st_size as u64;
        if self.seek_to_offset(size) {
            Some(size)
        } else {
            None
        }
    }

    fn seek_to_offset(&mut self, offset: u64) -> bool {
        if self.fd < 0 || offset > i64::MAX as u64 {
            return false;
        }
        unsafe { libc::lseek(self.fd, offset as libc::off_t, libc::SEEK_SET) != -1 }
    }
}

pub fn open_read_only_regular_file(path: &Path) -> Option<Box<dyn ReadOnlyFileReader>> {
    let c_path = path_to_cstring(path)?;
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return None;
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        unsafe {
            libc::close(fd);
        }
        return None;
    }
    Some(Box::new(PosixReadOnlyFile { fd }))
}

pub struct PosixLockHandle {
    fd: libc::c_int,
}

impl Drop for PosixLockHandle {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe {
                libc::close(self.fd);
            }
            self.fd = -1;
        }
    }
}

pub fn acquire_data_directory_lock(lock_path: &Path) -> Result<PosixLockHandle, PlatformFileError> {
    let c_path = path_to_cstring(lock_path).ok_or_else(|| PlatformFileError::IoError {
        path: PlatformPath::file_system_path(lock_path),
        code: libc::EINVAL,
    })?;
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            0o600,
        )
    };
    if fd < 0 {
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        return Err(map_errno(lock_path, err));
    }
    let ok = unsafe {
        let mut st: libc::stat = std::mem::zeroed();
        libc::fstat(fd, &mut st) == 0
            && (st.st_mode & libc::S_IFMT) == libc::S_IFREG
            && st.st_uid == libc::geteuid()
            && libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) == 0
    };
    if !ok {
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EWOULDBLOCK);
        unsafe {
            libc::close(fd);
        }
        return Err(PlatformFileError::IoError {
            path: PlatformPath::file_system_path(lock_path),
            code: err,
        });
    }
    Ok(PosixLockHandle { fd })
}

// MARK: - Trash (macOS NSFileManager & Linux FreeDesktop Trash 1.0)

#[cfg(target_os = "macos")]
pub fn move_to_trash(
    _adapter: &HostPlatformAdapter,
    path: &Path,
) -> Result<TrashOutcome, TrashError> {
    macos_trash::move_to_trash(path)
}

#[cfg(target_os = "macos")]
mod macos_trash {
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::ptr;

    use super::{TrashError, TrashOutcome};

    #[link(name = "Foundation", kind = "framework")]
    extern "C" {}

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
        fn objc_msgSend();
    }

    pub fn move_to_trash(path: &Path) -> Result<TrashOutcome, TrashError> {
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| TrashError::Failed("路径包含非法空字符".to_string()))?;

        unsafe {
            let pool = objc_autoreleasePoolPush();
            let result = move_to_trash_in_pool(&c_path);
            objc_autoreleasePoolPop(pool);
            result
        }
    }

    unsafe fn move_to_trash_in_pool(c_path: &CString) -> Result<TrashOutcome, TrashError> {
        let msg_send_0: extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const c_void);
        let msg_send_cstr: extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const c_void);
        let msg_send_obj: extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const c_void);
        let msg_send_trash: extern "C" fn(
            *mut c_void,
            *mut c_void,
            *mut c_void,
            *mut *mut c_void,
            *mut *mut c_void,
        ) -> libc::c_schar = std::mem::transmute(objc_msgSend as *const c_void);
        let msg_send_utf8: extern "C" fn(*mut c_void, *mut c_void) -> *const c_char =
            std::mem::transmute(objc_msgSend as *const c_void);

        let ns_string_cls = objc_getClass(c"NSString".as_ptr());
        let ns_url_cls = objc_getClass(c"NSURL".as_ptr());
        let ns_fm_cls = objc_getClass(c"NSFileManager".as_ptr());
        if ns_string_cls.is_null() || ns_url_cls.is_null() || ns_fm_cls.is_null() {
            return Err(TrashError::Unavailable("macOS Foundation 运行时不可用".to_string()));
        }

        let ns_path = msg_send_cstr(
            ns_string_cls,
            sel_registerName(c"stringWithUTF8String:".as_ptr()),
            c_path.as_ptr(),
        );
        if ns_path.is_null() {
            return Err(TrashError::Failed("无法构造 NSString 路径".to_string()));
        }

        let ns_url = msg_send_obj(
            ns_url_cls,
            sel_registerName(c"fileURLWithPath:".as_ptr()),
            ns_path,
        );
        if ns_url.is_null() {
            return Err(TrashError::Failed("无法构造 NSURL".to_string()));
        }

        let fm = msg_send_0(ns_fm_cls, sel_registerName(c"defaultManager".as_ptr()));
        let mut resulting_url: *mut c_void = ptr::null_mut();
        let mut ns_error: *mut c_void = ptr::null_mut();
        let ok = msg_send_trash(
            fm,
            sel_registerName(c"trashItemAtURL:resultingItemURL:error:".as_ptr()),
            ns_url,
            &mut resulting_url,
            &mut ns_error,
        );

        if ok != 0 {
            let location = if !resulting_url.is_null() {
                let path_obj = msg_send_0(resulting_url, sel_registerName(c"path".as_ptr()));
                if !path_obj.is_null() {
                    let utf8 = msg_send_utf8(path_obj, sel_registerName(c"UTF8String".as_ptr()));
                    if !utf8.is_null() {
                        Some(PathBuf::from(
                            CStr::from_ptr(utf8).to_string_lossy().into_owned(),
                        ))
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };
            return Ok(TrashOutcome::Trashed { location });
        }

        let message = if !ns_error.is_null() {
            let desc = msg_send_0(
                ns_error,
                sel_registerName(c"localizedDescription".as_ptr()),
            );
            if !desc.is_null() {
                let utf8 = msg_send_utf8(desc, sel_registerName(c"UTF8String".as_ptr()));
                if !utf8.is_null() {
                    CStr::from_ptr(utf8).to_string_lossy().into_owned()
                } else {
                    "无法移入废纸篓".to_string()
                }
            } else {
                "无法移入废纸篓".to_string()
            }
        } else {
            "无法移入废纸篓".to_string()
        };
        Err(TrashError::Failed(message))
    }
}

#[cfg(target_os = "linux")]
pub fn move_to_trash(
    adapter: &HostPlatformAdapter,
    path: &Path,
) -> Result<TrashOutcome, TrashError> {
    let data_home = xdg_path(&adapter.home_directory(), "XDG_DATA_HOME", ".local/share");
    linux_trash::move_to_trash(path, &data_home, adapter)
}

#[cfg(target_os = "linux")]
mod linux_trash {
    use std::ffi::CString;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::{
        path_to_cstring, FileKind, HostPlatformAdapter, PlatformAdapter, PlatformPath, Principal,
        TrashError, TrashOutcome,
    };

    const RENAME_NOREPLACE: libc::c_uint = 1;
    static TRASH_SEQ: AtomicU64 = AtomicU64::new(1);

    pub fn move_to_trash(
        path: &Path,
        data_home: &Path,
        platform: &HostPlatformAdapter,
    ) -> Result<TrashOutcome, TrashError> {
        let original = PlatformPath::file_system_path(path);
        let parent_raw = path
            .parent()
            .ok_or_else(|| TrashError::Unavailable(format!("无法确认回收目标：{original}")))?;
        let leaf = path
            .file_name()
            .ok_or_else(|| TrashError::Unavailable(format!("无法确认回收目标：{original}")))?;
        let parent = platform.resolve_symlinks(parent_raw);
        let source = parent.join(leaf);
        let source_path = PlatformPath::file_system_path(&source);

        let uid = match platform.current_principal() {
            Principal::Uid(u) => u,
            _ => return Err(TrashError::Unavailable(format!("无法确认回收目标：{original}"))),
        };
        let identity = platform
            .identity(&source)
            .map_err(|_| TrashError::Unavailable(format!("无法确认回收目标：{original}")))?;
        if !source_path.starts_with('/')
            || source_path == "/"
            || !matches!(
                identity.kind,
                FileKind::Regular | FileKind::Directory | FileKind::Symlink
            )
        {
            return Err(TrashError::Unavailable(format!(
                "无法确认回收目标：{original}"
            )));
        }

        let _ = std::fs::create_dir_all(data_home);
        let resolved_data_home = platform.resolve_symlinks(data_home);
        if platform
            .identity(&resolved_data_home)
            .map(|id| id.volume_id == identity.volume_id)
            .unwrap_or(false)
        {
            let root = resolved_data_home.join("Trash");
            return move_payload(&source, &root, &source_path);
        }

        let mut top = parent;
        if !platform
            .identity(&top)
            .map(|id| id.volume_id == identity.volume_id)
            .unwrap_or(false)
        {
            return Err(TrashError::Unavailable("无法安全回收挂载点".to_string()));
        }
        while top != Path::new("/") {
            let Some(ancestor) = top.parent() else {
                break;
            };
            if ancestor == top {
                break;
            }
            if !platform
                .identity(ancestor)
                .map(|id| id.volume_id == identity.volume_id)
                .unwrap_or(false)
            {
                break;
            }
            top = ancestor.to_path_buf();
        }
        let top_path = PlatformPath::file_system_path(&top);
        let prefix = if top_path.ends_with('/') {
            top_path.clone()
        } else {
            format!("{top_path}/")
        };
        let Some(relative) = source_path.strip_prefix(&prefix) else {
            return Err(TrashError::Unavailable("无法确定卷内还原路径".to_string()));
        };

        let shared = top.join(".Trash");
        if is_sticky_trash_dir(&shared) {
            if let Ok(moved) = move_payload(&source, &shared.join(uid.to_string()), relative) {
                return Ok(moved);
            }
        }
        move_payload(&source, &top.join(format!(".Trash-{uid}")), relative)
    }

    fn is_sticky_trash_dir(path: &Path) -> bool {
        let Some(c_path) = path_to_cstring(path) else {
            return false;
        };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::lstat(c_path.as_ptr(), &mut st) } != 0 {
            return false;
        }
        (st.st_mode & libc::S_IFMT) == libc::S_IFDIR && (st.st_mode & libc::S_ISVTX) != 0
    }

    fn open_private_directory(parent: libc::c_int, name: &CString) -> Result<libc::c_int, i32> {
        let rc = unsafe { libc::mkdirat(parent, name.as_ptr(), 0o700) };
        if rc != 0 {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
            if err != libc::EEXIST {
                return Err(err);
            }
        }
        let fd = unsafe {
            libc::openat(
                parent,
                name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO));
        }
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut st) } != 0
            || st.st_uid != unsafe { libc::geteuid() }
            || (st.st_mode & 0o077) != 0
        {
            unsafe {
                libc::close(fd);
            }
            return Err(libc::EACCES);
        }
        Ok(fd)
    }

    fn move_payload(
        source: &Path,
        root: &Path,
        restore_path: &str,
    ) -> Result<TrashOutcome, TrashError> {
        let source_path = PlatformPath::file_system_path(source);
        let root_path = PlatformPath::file_system_path(root);
        if source_path == root_path
            || source_path.starts_with(&format!("{root_path}/"))
            || root_path.starts_with(&format!("{source_path}/"))
        {
            return Err(TrashError::Unavailable("回收站目录及其祖先不可回收".to_string()));
        }

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = TRASH_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let name = format!("aicl-{pid}-{nanos}-{seq}");
        let info_name = format!("{name}.trashinfo");
        let metadata = format!(
            "[Trash Info]\nPath={}\nDeletionDate={}\n",
            encode_path(restore_path),
            local_timestamp()
        );

        let c_source = path_to_cstring(source)
            .ok_or_else(|| TrashError::Unavailable("无效源路径".to_string()))?;
        let c_root = path_to_cstring(root)
            .ok_or_else(|| TrashError::Unavailable("无效回收站路径".to_string()))?;
        let c_name = CString::new(name.as_bytes()).map_err(|_| TrashError::Unavailable("无效文件名".to_string()))?;
        let c_info_name = CString::new(info_name.as_bytes()).map_err(|_| TrashError::Unavailable("无效元数据文件名".to_string()))?;
        let c_files = CString::new("files").unwrap();
        let c_info = CString::new("info").unwrap();

        let root_fd = open_private_directory(libc::AT_FDCWD, &c_root)
            .map_err(|e| TrashError::Unavailable(format!("无法安全移入回收站（错误码 {e}）")))?;
        let files_fd = match open_private_directory(root_fd, &c_files) {
            Ok(fd) => fd,
            Err(e) => {
                unsafe { libc::close(root_fd) };
                return Err(TrashError::Unavailable(format!("无法安全移入回收站（错误码 {e}）")));
            }
        };
        let info_fd = match open_private_directory(root_fd, &c_info) {
            Ok(fd) => fd,
            Err(e) => {
                unsafe {
                    libc::close(files_fd);
                    libc::close(root_fd);
                }
                return Err(TrashError::Unavailable(format!("无法安全移入回收站（错误码 {e}）")));
            }
        };

        let meta_fd = unsafe {
            libc::openat(
                info_fd,
                c_info_name.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600,
            )
        };
        if meta_fd < 0 {
            let e = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
            unsafe {
                libc::close(info_fd);
                libc::close(files_fd);
                libc::close(root_fd);
            }
            return Err(TrashError::Unavailable(format!("无法安全移入回收站（错误码 {e}）")));
        }

        let bytes = metadata.as_bytes();
        let mut written = 0usize;
        let mut error = 0i32;
        while written < bytes.len() {
            let n = unsafe {
                libc::write(
                    meta_fd,
                    bytes[written..].as_ptr() as *const libc::c_void,
                    bytes.len() - written,
                )
            };
            if n < 0 {
                let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
                if err == libc::EINTR {
                    continue;
                }
                error = err;
                break;
            }
            if n == 0 {
                error = libc::EIO;
                break;
            }
            written += n as usize;
        }
        if error == 0 && unsafe { libc::fsync(meta_fd) } != 0 {
            error = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
        }
        if error == 0 {
            let rc = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    libc::AT_FDCWD,
                    c_source.as_ptr(),
                    files_fd,
                    c_name.as_ptr(),
                    RENAME_NOREPLACE,
                )
            };
            if rc != 0 {
                error = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO);
            }
        }

        if error != 0 {
            unsafe {
                libc::unlinkat(info_fd, c_info_name.as_ptr(), 0);
            }
        }
        unsafe {
            libc::close(meta_fd);
            libc::close(info_fd);
            libc::close(files_fd);
            libc::close(root_fd);
        }
        if error != 0 {
            return Err(TrashError::Unavailable(format!(
                "无法安全移入回收站（错误码 {error}）"
            )));
        }

        Ok(TrashOutcome::Trashed {
            location: Some(root.join("files").join(name)),
        })
    }

    fn encode_path(path: &str) -> String {
        const HEX: &[u8; 16] = b"0123456789ABCDEF";
        let mut out = String::with_capacity(path.len());
        for &b in path.as_bytes() {
            match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'/' | b'_' | b'~' => {
                    out.push(b as char);
                }
                _ => {
                    out.push('%');
                    out.push(HEX[(b >> 4) as usize] as char);
                    out.push(HEX[(b & 0x0f) as usize] as char);
                }
            }
        }
        out
    }

    fn local_timestamp() -> String {
        let now = unsafe { libc::time(std::ptr::null_mut()) };
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        unsafe {
            libc::localtime_r(&now, &mut tm);
        }
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}",
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec
        )
    }
}
