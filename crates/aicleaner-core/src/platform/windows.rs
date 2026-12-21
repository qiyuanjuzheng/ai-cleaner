use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use windows::core::{implement, w, HRESULT, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, SetHandleInformation, E_ABORT, ERROR_ACCESS_DENIED,
    ERROR_FILE_NOT_FOUND, ERROR_LOCK_VIOLATION, ERROR_NO_MORE_FILES, ERROR_PATH_NOT_FOUND,
    ERROR_SHARING_VIOLATION, HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT, HLOCAL,
    INVALID_HANDLE_VALUE, MAX_PATH, RPC_E_CHANGED_MODE, S_FALSE, S_OK,
};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, GetSecurityInfo, SE_FILE_OBJECT,
};
use windows::Win32::Security::{
    GetTokenInformation, TokenUser, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    TOKEN_QUERY, TOKEN_USER,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FileAttributeTagInfo, FileBasicInfo, FileIdInfo, FileStandardInfo, FindClose,
    FindFirstFileW, FindNextFileW, GetDiskFreeSpaceExW, GetDriveTypeW, GetFileAttributesW,
    GetFileInformationByHandle, GetFileInformationByHandleEx, GetFileSizeEx, GetFileType,
    GetFinalPathNameByHandleW, GetTempPathW, GetVolumePathNameW, ReadFile, SetFilePointerEx,
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN,
    FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_SYSTEM,
    FILE_ATTRIBUTE_TAG_INFO, FILE_BASIC_INFO, FILE_BEGIN,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
    FILE_GENERIC_WRITE, FILE_ID_INFO, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES,
    FILE_SHARE_DELETE, FILE_SHARE_MODE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_STANDARD_INFO,
    FILE_TYPE_CHAR, FILE_TYPE_DISK, FILE_TYPE_PIPE, GETFINALPATHNAMEBYHANDLE_FLAGS,
    INVALID_FILE_ATTRIBUTES, OPEN_ALWAYS,
    OPEN_EXISTING, READ_CONTROL, VOLUME_NAME_DOS, WIN32_FIND_DATAW,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::System::IO::DeviceIoControl;
use windows::Win32::System::Ioctl::FSCTL_GET_REPARSE_POINT;
use windows::Win32::System::LibraryLoader::{GetModuleFileNameW, GetModuleHandleW, GetProcAddress};
use windows::Win32::System::SystemInformation::{GetSystemInfo, SYSTEM_INFO};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Shell::{
    FileOperation, IFileOperation, IFileOperationProgressSink, IFileOperationProgressSink_Impl,
    IShellItem, SHCreateItemFromParsingName, SHGetKnownFolderPath, SHQueryRecycleBinW,
    FOLDERID_Desktop, FOLDERID_Documents, FOLDERID_Downloads, FOLDERID_LocalAppData,
    FOLDERID_Music, FOLDERID_Pictures, FOLDERID_Profile, FOLDERID_RoamingAppData, FOLDERID_Videos,
    FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FOF_ALLOWUNDO, FOF_NOERRORUI, FOF_SILENT,
    KNOWN_FOLDER_FLAG, SHQUERYRBINFO, SIGDN_FILESYSPATH, TSF_DELETE_RECYCLE_IF_POSSIBLE,
};

use super::{
    DiskCapacity, FileIdentity, FileKind, FileTimestamp, HostPlatformAdapter, PathPlaceholder,
    PlatformAdapter, PlatformFileError, PlatformKind, PlatformPath, Principal, ReadOnlyFileReader,
    TemporaryRoots, TrashError, TrashOutcome,
};

const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;
const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
const DRIVE_FIXED: u32 = 3;
const HR_RECYCLE_SIZE_TOO_BIG: HRESULT = HRESULT(0x8027_0022u32 as i32);
const HR_RECYCLE_FORCE_NUKE: HRESULT = HRESULT(0x8027_0023u32 as i32);
const HR_RECYCLE_BIN_NOT_FOUND: HRESULT = HRESULT(0x8027_0024u32 as i32);

pub(crate) fn path_to_wide(path: &Path, allow_long_prefix: bool, strip_long_prefix: bool) -> Vec<u16> {
    let raw_str = PlatformPath::file_system_path(path);
    str_to_wide_path(&raw_str, allow_long_prefix, strip_long_prefix)
}

pub(crate) fn str_to_wide_path(
    raw: &str,
    allow_long_prefix: bool,
    strip_long_prefix: bool,
) -> Vec<u16> {
    let mut s = raw.replace('/', "\\");
    if s.len() >= 3
        && s.starts_with('\\')
        && s.as_bytes()[1].is_ascii_alphabetic()
        && s.as_bytes()[2] == b':'
    {
        s = s[1..].to_string();
    }
    if strip_long_prefix {
        if let Some(after) = s.strip_prefix(r"\\?\") {
            if after
                .as_bytes()
                .get(..4)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"UNC\\"))
            {
                s = format!(r"\\{}", &after[4..]);
            } else {
                s = after.to_string();
            }
        }
    }
    if allow_long_prefix
        && s.len() >= 248
        && !s.starts_with(r"\\?\")
        && s.as_bytes()[0].is_ascii_alphabetic()
        && s.as_bytes()[1] == b':'
        && s.as_bytes()[2] == b'\\'
    {
        s = format!(r"\\?\{s}");
    }
    OsString::from(s).encode_wide().chain(Some(0)).collect()
}

fn wide_slice_to_string(slice: &[u16]) -> String {
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    OsString::from_wide(&slice[..end])
        .to_string_lossy()
        .into_owned()
}

fn filetime_to_unix(ticks: i64) -> FileTimestamp {
    const EPOCH_DIFF: i64 = 116_444_736_000_000_000;
    let rel = ticks - EPOCH_DIFF;
    let mut sec = rel / 10_000_000;
    let mut rem = rel % 10_000_000;
    if rem < 0 {
        sec -= 1;
        rem += 10_000_000;
    }
    FileTimestamp::new(sec, (rem * 100) as i32)
}

fn map_win_error(path: &Path, code: u32) -> PlatformFileError {
    let p = PlatformPath::file_system_path(path);
    if code == ERROR_FILE_NOT_FOUND.0 || code == ERROR_PATH_NOT_FOUND.0 {
        PlatformFileError::NotFound(p)
    } else if code == ERROR_ACCESS_DENIED.0 {
        PlatformFileError::AccessDenied(p)
    } else {
        PlatformFileError::IoError {
            path: p,
            code: code as i32,
        }
    }
}

pub fn processor_count() -> usize {
    let mut si = SYSTEM_INFO::default();
    unsafe {
        GetSystemInfo(&mut si);
    }
    if si.dwNumberOfProcessors > 0 {
        si.dwNumberOfProcessors as usize
    } else {
        1
    }
}

pub fn is_executable_file(path: &Path) -> bool {
    let wpath = path_to_wide(path, true, false);
    if wpath.len() <= 1 {
        return false;
    }
    let attrs = unsafe { GetFileAttributesW(PCWSTR(wpath.as_ptr())) };
    attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY.0) == 0
}

fn known_folder(rfid: *const windows::core::GUID) -> Option<PathBuf> {
    let pwstr = unsafe { SHGetKnownFolderPath(rfid, KNOWN_FOLDER_FLAG(0), None).ok()? };
    if pwstr.is_null() {
        return None;
    }
    let s = unsafe { pwstr.to_string().ok() };
    unsafe {
        CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
    }
    s.filter(|v| !v.is_empty()).map(PathBuf::from)
}

pub fn home_directory() -> PathBuf {
    known_folder(&FOLDERID_Profile)
        .or_else(|| std::env::var("USERPROFILE").ok().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from(r"C:\"))
}

pub fn protected_user_directories() -> Vec<PathBuf> {
    [
        &FOLDERID_Desktop as *const _,
        &FOLDERID_Documents,
        &FOLDERID_Downloads,
        &FOLDERID_Pictures,
        &FOLDERID_Music,
        &FOLDERID_Videos,
    ]
    .into_iter()
    .filter_map(known_folder)
    .collect()
}

pub fn resolve_placeholder(
    adapter: &HostPlatformAdapter,
    placeholder: PathPlaceholder,
) -> Option<PathBuf> {
    match (adapter.platform(), placeholder) {
        (_, PathPlaceholder::Home) => Some(adapter.home_directory()),
        (_, PathPlaceholder::Tmp) => Some(adapter.temporary_roots().user),
        (PlatformKind::Windows, PathPlaceholder::AppData) => known_folder(&FOLDERID_RoamingAppData)
            .or_else(|| std::env::var("APPDATA").ok().map(PathBuf::from)),
        (PlatformKind::Windows, PathPlaceholder::LocalAppData) => {
            known_folder(&FOLDERID_LocalAppData)
                .or_else(|| std::env::var("LOCALAPPDATA").ok().map(PathBuf::from))
        }
        _ => None,
    }
}

pub fn temporary_roots() -> TemporaryRoots {
    let user = win_user_temp_dir().unwrap_or_else(std::env::temp_dir);
    TemporaryRoots { shared: None, user }
}

fn win_user_temp_dir() -> Option<PathBuf> {
    type GetTempPath2Fn = unsafe extern "system" fn(u32, *mut u16) -> u32;
    let mut buf = vec![0u16; MAX_PATH as usize + 64];
    let mut got = 0u32;
    unsafe {
        if let Ok(k32) = GetModuleHandleW(w!("kernel32.dll")) {
            if let Some(proc_fn) = GetProcAddress(k32, windows::core::s!("GetTempPath2W")) {
                let f: GetTempPath2Fn = std::mem::transmute(proc_fn);
                got = f(buf.len() as u32, buf.as_mut_ptr());
            }
        }
        if got == 0 || got as usize >= buf.len() {
            got = GetTempPathW(Some(&mut buf));
        }
    }
    if got == 0 || got as usize >= buf.len() {
        return None;
    }
    Some(PathBuf::from(wide_slice_to_string(&buf[..got as usize])))
}

pub fn current_principal() -> Principal {
    let mut token = HANDLE::default();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.is_err() {
        return Principal::Sid(String::new());
    }
    let mut needed = 0u32;
    let _ = unsafe { GetTokenInformation(token, TokenUser, None, 0, &mut needed) };
    if needed == 0 {
        let _ = unsafe { CloseHandle(token) };
        return Principal::Sid(String::new());
    }
    let mut buf = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    let buf_bytes = (buf.len() * std::mem::size_of::<usize>()) as u32;
    let mut sid_str = String::new();
    if unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            buf_bytes,
            &mut needed,
        )
    }
    .is_ok()
        && (needed as usize) >= std::mem::size_of::<TOKEN_USER>()
    {
        let user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
        if !user.User.Sid.is_invalid() {
            let mut pwstr = PWSTR::null();
            if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut pwstr) }.is_ok()
                && !pwstr.is_null()
            {
                if let Ok(s) = unsafe { pwstr.to_string() } {
                    sid_str = s;
                }
                let _ = unsafe { LocalFree(Some(HLOCAL(pwstr.0 as *mut core::ffi::c_void))) };
            }
        }
    }
    let _ = unsafe { CloseHandle(token) };
    Principal::Sid(sid_str)
}

pub fn file_identity(path: &Path) -> Result<FileIdentity, PlatformFileError> {
    let wpath = path_to_wide(path, true, false);
    if wpath.len() <= 1 {
        return Err(PlatformFileError::NotFound(PlatformPath::file_system_path(
            path,
        )));
    }
    let share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    let flags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
    let mut have_read_control = true;
    let handle = match unsafe {
        CreateFileW(
            PCWSTR(wpath.as_ptr()),
            FILE_READ_ATTRIBUTES.0 | READ_CONTROL.0,
            share,
            None,
            OPEN_EXISTING,
            flags,
            None,
        )
    } {
        Ok(h) => h,
        Err(_) => {
            let err = unsafe { GetLastError() };
            if err == ERROR_ACCESS_DENIED {
                have_read_control = false;
                unsafe {
                    CreateFileW(
                        PCWSTR(wpath.as_ptr()),
                        FILE_READ_ATTRIBUTES.0,
                        share,
                        None,
                        OPEN_EXISTING,
                        flags,
                        None,
                    )
                }
                .map_err(|_| map_win_error(path, unsafe { GetLastError().0 }))?
            } else {
                return Err(map_win_error(path, err.0));
            }
        }
    };

    let res = read_identity_from_handle(path, handle, have_read_control);
    let _ = unsafe { CloseHandle(handle) };
    res
}

fn read_identity_from_handle(
    path: &Path,
    handle: HANDLE,
    have_read_control: bool,
) -> Result<FileIdentity, PlatformFileError> {
    let mut basic = FILE_BASIC_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            &mut basic as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    }
    .is_err()
    {
        return Err(map_win_error(path, unsafe { GetLastError().0 }));
    }

    let mut size: i64 = 0;
    let mut link_count: Option<u32> = None;
    let mut std_info = FILE_STANDARD_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            &mut std_info as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
        )
    }
    .is_ok()
    {
        size = std_info.EndOfFile;
        link_count = Some(std_info.NumberOfLinks);
    }

    let mut volume_id: u64 = 0;
    let mut file_id: u64 = 0;
    let mut file_id_high: u64 = 0;
    let mut id_info = FILE_ID_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileIdInfo,
            &mut id_info as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    }
    .is_ok()
    {
        volume_id = id_info.VolumeSerialNumber;
        file_id = u64::from_le_bytes(id_info.FileId.Identifier[0..8].try_into().unwrap());
        file_id_high = u64::from_le_bytes(id_info.FileId.Identifier[8..16].try_into().unwrap());
    } else {
        let mut bhfi = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(handle, &mut bhfi) }.is_ok() {
            volume_id = bhfi.dwVolumeSerialNumber as u64;
            file_id = ((bhfi.nFileIndexHigh as u64) << 32) | (bhfi.nFileIndexLow as u64);
            if size == 0 {
                size = (((bhfi.nFileSizeHigh as u64) << 32) | (bhfi.nFileSizeLow as u64)) as i64;
            }
            if link_count.is_none() {
                link_count = Some(bhfi.nNumberOfLinks);
            }
        }
    }

    let attrs = basic.FileAttributes;
    let is_hidden_or_system = (attrs & (FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0)) != 0;

    let kind = if (attrs & FILE_ATTRIBUTE_REPARSE_POINT.0) != 0 {
        let mut tag_info = FILE_ATTRIBUTE_TAG_INFO::default();
        let tag = if unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileAttributeTagInfo,
                &mut tag_info as *mut _ as *mut core::ffi::c_void,
                std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        }
        .is_ok()
        {
            tag_info.ReparseTag
        } else {
            0
        };
        if tag == IO_REPARSE_TAG_SYMLINK {
            FileKind::Symlink
        } else {
            FileKind::ReparsePoint { tag }
        }
    } else if (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0 {
        FileKind::Directory
    } else {
        match unsafe { GetFileType(handle) } {
            FILE_TYPE_DISK => FileKind::Regular,
            FILE_TYPE_PIPE => FileKind::Fifo,
            FILE_TYPE_CHAR => FileKind::Device,
            _ => FileKind::Other,
        }
    };

    let modified_timestamp = filetime_to_unix(basic.LastWriteTime);
    let changed_timestamp = if basic.ChangeTime > 0 {
        Some(filetime_to_unix(basic.ChangeTime))
    } else {
        None
    };
    let created_timestamp = if basic.CreationTime > 0 {
        Some(filetime_to_unix(basic.CreationTime))
    } else {
        None
    };

    let mut owner = None;
    if have_read_control {
        let mut owner_sid = PSID::default();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let rc = unsafe {
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                Some(&mut owner_sid),
                None,
                None,
                None,
                Some(&mut sd),
            )
        };
        if rc.0 == 0 {
            if !owner_sid.is_invalid() {
                let mut pwstr = PWSTR::null();
                if unsafe { ConvertSidToStringSidW(owner_sid, &mut pwstr) }.is_ok()
                    && !pwstr.is_null()
                {
                    if let Ok(s) = unsafe { pwstr.to_string() } {
                        if !s.is_empty() {
                            owner = Some(Principal::Sid(s));
                        }
                    }
                    let _ =
                        unsafe { LocalFree(Some(HLOCAL(pwstr.0 as *mut core::ffi::c_void))) };
                }
            }
            if !sd.is_invalid() {
                let _ = unsafe { LocalFree(Some(HLOCAL(sd.0))) };
            }
        }
    }

    Ok(FileIdentity {
        kind,
        owner,
        volume_id,
        file_id,
        file_id_high,
        size,
        modified_timestamp,
        changed_timestamp,
        created_timestamp,
        is_hidden_or_system,
        link_count,
    })
}

pub fn disk_capacity(path: &Path) -> Option<DiskCapacity> {
    let wpath = path_to_wide(path, false, true);
    let mut avail: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wpath.as_ptr()),
            Some(&mut avail),
            Some(&mut total),
            Some(&mut total_free),
        )
        .ok()?;
    }
    Some(DiskCapacity {
        total: total.min(i64::MAX as u64) as i64,
        available: avail.min(i64::MAX as u64) as i64,
    })
}

pub fn has_active_file_lock(path: &Path) -> bool {
    let wpath = path_to_wide(path, true, false);
    if wpath.len() <= 1 {
        return false;
    }
    match unsafe {
        CreateFileW(
            PCWSTR(wpath.as_ptr()),
            FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0,
            FILE_SHARE_MODE(0),
            None,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
    } {
        Ok(h) => {
            let _ = unsafe { CloseHandle(h) };
            false
        }
        Err(_) => {
            let err = unsafe { GetLastError() };
            if err == ERROR_SHARING_VIOLATION || err == ERROR_LOCK_VIOLATION {
                return true;
            }
            if err == ERROR_ACCESS_DENIED {
                match unsafe {
                    CreateFileW(
                        PCWSTR(wpath.as_ptr()),
                        FILE_GENERIC_READ.0,
                        FILE_SHARE_MODE(0),
                        None,
                        OPEN_EXISTING,
                        FILE_FLAG_OPEN_REPARSE_POINT,
                        None,
                    )
                } {
                    Ok(h) => {
                        let _ = unsafe { CloseHandle(h) };
                        false
                    }
                    Err(_) => {
                        let err2 = unsafe { GetLastError() };
                        err2 == ERROR_SHARING_VIOLATION || err2 == ERROR_LOCK_VIOLATION
                    }
                }
            } else {
                false
            }
        }
    }
}

pub fn resolve_real_path(path: &Path) -> Option<PathBuf> {
    let wpath = path_to_wide(path, true, false);
    let h = unsafe {
        CreateFileW(
            PCWSTR(wpath.as_ptr()),
            FILE_READ_ATTRIBUTES.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
        .ok()?
    };
    let final_flags = GETFINALPATHNAMEBYHANDLE_FLAGS(FILE_NAME_NORMALIZED.0 | VOLUME_NAME_DOS.0);
    let mut empty = [];
    let needed = unsafe { GetFinalPathNameByHandleW(h, &mut empty, final_flags) };
    if needed == 0 {
        let _ = unsafe { CloseHandle(h) };
        return None;
    }
    let mut buf = vec![0u16; needed as usize + 2];
    let written = unsafe { GetFinalPathNameByHandleW(h, &mut buf, final_flags) };
    let _ = unsafe { CloseHandle(h) };
    if written == 0 || written as usize >= buf.len() {
        return None;
    }
    let raw = wide_slice_to_string(&buf[..written as usize]);
    let clean = if let Some(after) = raw.strip_prefix(r"\\?\") {
        if after
            .as_bytes()
            .get(..4)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"UNC\\"))
        {
            format!(r"\\{}", &after[4..])
        } else {
            after.to_string()
        }
    } else {
        raw
    };
    Some(PathBuf::from(clean))
}

pub fn read_link(path: &Path) -> Option<String> {
    let wpath = path_to_wide(path, true, false);
    let h = unsafe {
        CreateFileW(
            PCWSTR(wpath.as_ptr()),
            FILE_READ_ATTRIBUTES.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
        .ok()?
    };
    let mut raw = vec![0u8; 16 * 1024];
    let mut returned = 0u32;
    let ok = unsafe {
        DeviceIoControl(
            h,
            FSCTL_GET_REPARSE_POINT,
            None,
            0,
            Some(raw.as_mut_ptr() as *mut core::ffi::c_void),
            raw.len() as u32,
            Some(&mut returned),
            None,
        )
        .is_ok()
    };
    let _ = unsafe { CloseHandle(h) };
    if !ok || returned < 16 {
        return None;
    }
    let returned = returned as usize;
    let tag = u32::from_le_bytes(raw[0..4].try_into().ok()?);
    let (header_size, subst_offset, subst_len) = if tag == IO_REPARSE_TAG_SYMLINK {
        if returned < 20 {
            return None;
        }
        let off = u16::from_le_bytes(raw[8..10].try_into().ok()?) as usize;
        let len = u16::from_le_bytes(raw[10..12].try_into().ok()?) as usize;
        (20usize, off, len)
    } else if tag == IO_REPARSE_TAG_MOUNT_POINT {
        let off = u16::from_le_bytes(raw[8..10].try_into().ok()?) as usize;
        let len = u16::from_le_bytes(raw[10..12].try_into().ok()?) as usize;
        (16usize, off, len)
    } else {
        return None;
    };

    let avail = returned.checked_sub(header_size)?;
    if subst_offset % 2 != 0 || subst_len % 2 != 0 || subst_offset > avail || subst_len > avail - subst_offset {
        return None;
    }
    let bytes = &raw[header_size + subst_offset..header_size + subst_offset + subst_len];
    let wide: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let target = wide_slice_to_string(&wide);
    let clean = if let Some(after) = target.strip_prefix(r"\??\") {
        if after
            .as_bytes()
            .get(..7)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"Volume{"))
        {
            return None;
        }
        if after
            .as_bytes()
            .get(..4)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"UNC\\"))
        {
            format!(r"\\{}", &after[4..])
        } else {
            after.to_string()
        }
    } else {
        target
    };
    Some(clean.replace('\\', "/"))
}

pub fn list_directory(path: &Path) -> Result<Vec<PathBuf>, PlatformFileError> {
    let id = file_identity(path)?;
    if id.kind != FileKind::Directory {
        return Err(PlatformFileError::AccessDenied(
            PlatformPath::file_system_path(path),
        ));
    }
    let mut pattern = PlatformPath::file_system_path(path).replace('/', "\\");
    if !pattern.ends_with('\\') {
        pattern.push('\\');
    }
    pattern.push('*');
    let wpat = str_to_wide_path(&pattern, true, false);
    let mut find_data = WIN32_FIND_DATAW::default();
    let h = match unsafe { FindFirstFileW(PCWSTR(wpat.as_ptr()), &mut find_data) } {
        Ok(handle) => handle,
        Err(_) => {
            let err = unsafe { GetLastError() };
            if err == ERROR_FILE_NOT_FOUND {
                return Ok(Vec::new());
            }
            return Err(map_win_error(path, err.0));
        }
    };

    let mut entries = Vec::new();
    let mut list_err: Option<u32> = None;
    loop {
        let name = wide_slice_to_string(&find_data.cFileName);
        if name != "." && name != ".." {
            entries.push(path.join(name));
        }
        if unsafe { FindNextFileW(h, &mut find_data) }.is_err() {
            let err = unsafe { GetLastError() };
            if err != ERROR_NO_MORE_FILES {
                list_err = Some(err.0);
            }
            break;
        }
    }
    let _ = unsafe { FindClose(h) };
    if let Some(code) = list_err {
        return Err(map_win_error(path, code));
    }
    Ok(entries)
}

struct WinReadOnlyFile {
    handle: HANDLE,
}

unsafe impl Send for WinReadOnlyFile {}

impl Drop for WinReadOnlyFile {
    fn drop(&mut self) {
        if !self.handle.is_invalid() {
            let _ = unsafe { CloseHandle(self.handle) };
            self.handle = INVALID_HANDLE_VALUE;
        }
    }
}

impl ReadOnlyFileReader for WinReadOnlyFile {
    fn read_up_to(&mut self, count: usize) -> Option<Vec<u8>> {
        if self.handle.is_invalid() || count == 0 {
            return None;
        }
        let mut buf = vec![0u8; count];
        let mut total = 0usize;
        while total < count {
            let remaining = (count - total).min(0x7FFF_FFFF);
            let mut got = 0u32;
            let ok = unsafe {
                ReadFile(
                    self.handle,
                    Some(&mut buf[total..total + remaining]),
                    Some(&mut got),
                    None,
                )
                .is_ok()
            };
            if !ok || got == 0 {
                break;
            }
            total += got as usize;
        }
        if total == 0 {
            return None;
        }
        buf.truncate(total);
        Some(buf)
    }

    fn seek_to_end(&mut self) -> Option<u64> {
        if self.handle.is_invalid() {
            return None;
        }
        let mut sz = 0i64;
        unsafe { GetFileSizeEx(self.handle, &mut sz).ok()? };
        if sz < 0 {
            return None;
        }
        if self.seek_to_offset(sz as u64) {
            Some(sz as u64)
        } else {
            None
        }
    }

    fn seek_to_offset(&mut self, offset: u64) -> bool {
        if self.handle.is_invalid() || offset > i64::MAX as u64 {
            return false;
        }
        unsafe { SetFilePointerEx(self.handle, offset as i64, None, FILE_BEGIN).is_ok() }
    }
}

pub fn open_read_only_regular_file(path: &Path) -> Option<Box<dyn ReadOnlyFileReader>> {
    let wpath = path_to_wide(path, true, false);
    let h = unsafe {
        CreateFileW(
            PCWSTR(wpath.as_ptr()),
            FILE_GENERIC_READ.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
        .ok()?
    };
    let mut basic = FILE_BASIC_INFO::default();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            h,
            FileBasicInfo,
            &mut basic as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
        .is_ok()
    };
    if !ok
        || (basic.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY.0 | FILE_ATTRIBUTE_REPARSE_POINT.0))
            != 0
        || unsafe { GetFileType(h) } != FILE_TYPE_DISK
    {
        let _ = unsafe { CloseHandle(h) };
        return None;
    }
    Some(Box::new(WinReadOnlyFile { handle: h }))
}

pub struct WinLockHandle {
    handle: HANDLE,
}

unsafe impl Send for WinLockHandle {}

impl Drop for WinLockHandle {
    fn drop(&mut self) {
        if !self.handle.is_invalid() {
            let _ = unsafe { CloseHandle(self.handle) };
            self.handle = INVALID_HANDLE_VALUE;
        }
    }
}

pub fn acquire_data_directory_lock(lock_path: &Path) -> Result<WinLockHandle, PlatformFileError> {
    let wpath = path_to_wide(lock_path, true, false);
    let h = unsafe {
        CreateFileW(
            PCWSTR(wpath.as_ptr()),
            FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0,
            FILE_SHARE_MODE(0),
            None,
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            None,
        )
    }
    .map_err(|_| map_win_error(lock_path, unsafe { GetLastError().0 }))?;

    let _ = unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) };

    let mut basic = FILE_BASIC_INFO::default();
    let valid = unsafe {
        GetFileInformationByHandleEx(
            h,
            FileBasicInfo,
            &mut basic as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
        .is_ok()
    } && (basic.FileAttributes
        & (FILE_ATTRIBUTE_DIRECTORY.0 | FILE_ATTRIBUTE_REPARSE_POINT.0))
        == 0;
    if !valid {
        let _ = unsafe { CloseHandle(h) };
        return Err(PlatformFileError::AccessDenied(
            PlatformPath::file_system_path(lock_path),
        ));
    }
    Ok(WinLockHandle { handle: h })
}

// MARK: - Windows Recycle Bin (IFileOperation + PreDeleteItem Recycle-Only Guard)

struct RecycleSinkState {
    rejected_non_recycle: AtomicBool,
    recycled: AtomicBool,
    dest_path: Mutex<Option<PathBuf>>,
}

impl RecycleSinkState {
    fn new() -> Self {
        Self {
            rejected_non_recycle: AtomicBool::new(false),
            recycled: AtomicBool::new(false),
            dest_path: Mutex::new(None),
        }
    }
}

#[implement(IFileOperationProgressSink)]
struct RecycleOnlySink {
    state: Arc<RecycleSinkState>,
}

impl IFileOperationProgressSink_Impl for RecycleOnlySink_Impl {
    fn StartOperations(&self) -> windows::core::Result<()> {
        Ok(())
    }

    fn FinishOperations(&self, _hrresult: HRESULT) -> windows::core::Result<()> {
        Ok(())
    }

    fn PreRenameItem(
        &self,
        _dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn PostRenameItem(
        &self,
        _dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
        _hrrename: HRESULT,
        _psinewlycreated: windows::core::Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn PreMoveItem(
        &self,
        _dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
        _psidestinationfolder: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn PostMoveItem(
        &self,
        _dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
        _psidestinationfolder: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
        _hrmove: HRESULT,
        _psinewlycreated: windows::core::Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn PreCopyItem(
        &self,
        _dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
        _psidestinationfolder: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn PostCopyItem(
        &self,
        _dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
        _psidestinationfolder: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
        _hrcopy: HRESULT,
        _psinewlycreated: windows::core::Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn PreDeleteItem(
        &self,
        dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        if (dwflags & (TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32)) == 0 {
            self.state.rejected_non_recycle.store(true, Ordering::SeqCst);
            return Err(windows::core::Error::from_hresult(E_ABORT));
        }
        Ok(())
    }

    fn PostDeleteItem(
        &self,
        _dwflags: u32,
        _psiitem: windows::core::Ref<'_, IShellItem>,
        hrdelete: HRESULT,
        psinewlycreated: windows::core::Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        if hrdelete.is_ok() {
            if let Some(created) = psinewlycreated.as_ref() {
                self.state.recycled.store(true, Ordering::SeqCst);
                if let Ok(pwstr) = unsafe { created.GetDisplayName(SIGDN_FILESYSPATH) } {
                    if !pwstr.is_null() {
                        if let Ok(s) = unsafe { pwstr.to_string() } {
                            if let Ok(mut guard) = self.state.dest_path.lock() {
                                *guard = Some(PathBuf::from(s));
                            }
                        }
                        unsafe {
                            CoTaskMemFree(Some(pwstr.0 as *const core::ffi::c_void));
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn PreNewItem(
        &self,
        _dwflags: u32,
        _psidestinationfolder: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn PostNewItem(
        &self,
        _dwflags: u32,
        _psidestinationfolder: windows::core::Ref<'_, IShellItem>,
        _psznewname: &PCWSTR,
        _psztemplatename: &PCWSTR,
        _dwfileattributes: u32,
        _hrnew: HRESULT,
        _psinewitem: windows::core::Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn UpdateProgress(&self, _iworktotal: u32, _iworksofar: u32) -> windows::core::Result<()> {
        Ok(())
    }

    fn ResetTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }

    fn PauseTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }

    fn ResumeTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }
}

pub fn move_to_trash(
    adapter: &HostPlatformAdapter,
    path: &Path,
) -> Result<TrashOutcome, TrashError> {
    let kind = adapter
        .identity(path)
        .map(|id| id.kind)
        .map_err(|_| TrashError::Unavailable("无法确认安全的 Windows 回收目标".to_string()))?;
    if !matches!(kind, FileKind::Regular | FileKind::Directory) {
        return Err(TrashError::Unavailable(
            "无法确认安全的 Windows 回收目标".to_string(),
        ));
    }

    let wpath = path_to_wide(path, false, true);
    if wpath.len() <= 1 {
        return Err(TrashError::Failed("invalid path".to_string()));
    }
    // 1. Reject UNC network paths immediately
    if wpath.len() >= 3 && wpath[0] == b'\\' as u16 && wpath[1] == b'\\' as u16 {
        return Err(TrashError::Unavailable(
            "network UNC paths do not support Windows Recycle Bin".to_string(),
        ));
    }

    // 2. Pre-flight drive type & Recycle Bin availability check
    let vol_query_wpath = if wpath.len() >= MAX_PATH as usize {
        path_to_wide(path, true, false)
    } else {
        wpath.clone()
    };
    let mut vol_root = vec![0u16; vol_query_wpath.len().max(MAX_PATH as usize) + 16];
    if unsafe { GetVolumePathNameW(PCWSTR(vol_query_wpath.as_ptr()), &mut vol_root) }.is_err() {
        return Err(TrashError::Unavailable(
            "unable to determine volume root for Recycle Bin check".to_string(),
        ));
    }
    if unsafe { GetDriveTypeW(PCWSTR(vol_root.as_ptr())) } != DRIVE_FIXED {
        return Err(TrashError::Unavailable(
            "non-fixed drive does not support safe Recycle Bin move".to_string(),
        ));
    }
    let mut rb_info = SHQUERYRBINFO {
        cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
        ..Default::default()
    };
    if unsafe { SHQueryRecycleBinW(PCWSTR(vol_root.as_ptr()), &mut rb_info) }.is_err() {
        return Err(TrashError::Unavailable(
            "Recycle Bin is unavailable on this volume".to_string(),
        ));
    }

    // 3. Execute COM IFileOperation on a guaranteed STA thread with recycle-only flags + PreDeleteItem abort guard
    let hr_co = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    if hr_co == RPC_E_CHANGED_MODE {
        // Calling thread is already MTA; Shell IFileOperation requires STA, so run on a clean STA worker thread.
        let owned_wpath = wpath;
        return std::thread::spawn(move || {
            let worker_hr =
                unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
            let worker_uninit = worker_hr == S_OK || worker_hr == S_FALSE;
            if worker_hr.is_err() {
                return Err(TrashError::Failed(
                    "COM STA initialization failed on worker thread".to_string(),
                ));
            }
            let result = perform_recycle_file_operation(&owned_wpath);
            if worker_uninit {
                unsafe {
                    CoUninitialize();
                }
            }
            result
        })
        .join()
        .unwrap_or_else(|_| Err(TrashError::Failed("COM STA worker thread panicked".to_string())));
    }
    let should_uninit = hr_co == S_OK || hr_co == S_FALSE;
    if hr_co.is_err() {
        return Err(TrashError::Failed("COM initialization failed".to_string()));
    }

    let outcome = perform_recycle_file_operation(&wpath);

    if should_uninit {
        unsafe {
            CoUninitialize();
        }
    }
    outcome
}

fn perform_recycle_file_operation(wpath: &[u16]) -> Result<TrashOutcome, TrashError> {
    let op: IFileOperation = unsafe { CoCreateInstance(&FileOperation, None, CLSCTX_ALL) }
        .map_err(|e| TrashError::Failed(format!("CoCreateInstance failed: {e}")))?;

    let flags = FOFX_RECYCLEONDELETE
        | FOF_ALLOWUNDO
        | FOF_NOERRORUI
        | FOF_SILENT
        | FOFX_EARLYFAILURE;
    unsafe { op.SetOperationFlags(flags) }
        .map_err(|e| TrashError::Failed(format!("SetOperationFlags failed: {e}")))?;

    let sink_state = Arc::new(RecycleSinkState::new());
    let sink: IFileOperationProgressSink = RecycleOnlySink {
        state: Arc::clone(&sink_state),
    }
    .into();
    let cookie = unsafe { op.Advise(&sink) }
        .map_err(|e| TrashError::Failed(format!("IFileOperation::Advise failed: {e}")))?;

    let item: IShellItem =
        unsafe { SHCreateItemFromParsingName(PCWSTR(wpath.as_ptr()), None) }.map_err(|e| {
            let _ = unsafe { op.Unadvise(cookie) };
            TrashError::Failed(format!("SHCreateItemFromParsingName failed: {e}"))
        })?;

    if let Err(e) = unsafe { op.DeleteItem(&item, None) } {
        let _ = unsafe { op.Unadvise(cookie) };
        return Err(TrashError::Failed(format!("DeleteItem failed: {e}")));
    }

    let perform_res = unsafe { op.PerformOperations() };
    let aborted = unsafe { op.GetAnyOperationsAborted() }
        .map(|b| b.as_bool())
        .unwrap_or(false);
    let _ = unsafe { op.Unadvise(cookie) };

    let hr = match &perform_res {
        Ok(()) => S_OK,
        Err(e) => e.code(),
    };

    if sink_state.rejected_non_recycle.load(Ordering::SeqCst)
        || hr == HR_RECYCLE_SIZE_TOO_BIG
        || hr == HR_RECYCLE_FORCE_NUKE
        || hr == HR_RECYCLE_BIN_NOT_FOUND
    {
        return Err(TrashError::Unavailable(
            "Recycle Bin refused safe recycle; operation aborted without permanent deletion"
                .to_string(),
        ));
    }

    if perform_res.is_err() || aborted || !sink_state.recycled.load(Ordering::SeqCst) {
        return Err(TrashError::Failed(format!(
            "IFileOperation failed (hr=0x{:08x}, aborted={aborted})",
            hr.0 as u32
        )));
    }

    let location = sink_state.dest_path.lock().ok().and_then(|g| g.clone());
    Ok(TrashOutcome::Trashed { location })
}

pub fn query_process_image_path(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
    let mut buf = vec![0u16; 32768];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
            .is_ok()
    };
    unsafe {
        let _ = CloseHandle(handle);
    }
    if !ok || len == 0 {
        return None;
    }
    let path = OsString::from_wide(&buf[..len as usize])
        .to_string_lossy()
        .into_owned();
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

#[allow(dead_code)]
pub fn current_executable_path() -> Option<PathBuf> {
    let mut buf = vec![0u16; 32768];
    let got = unsafe { GetModuleFileNameW(None, &mut buf) };
    if got == 0 || got as usize >= buf.len() {
        return None;
    }
    Some(PathBuf::from(wide_slice_to_string(&buf[..got as usize])))
}
