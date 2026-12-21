use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

/// Outcome of a single direct-argv subprocess invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessRunResult {
    pub exit_code: i32,
    pub standard_output: String,
    pub standard_error: String,
    pub timed_out: bool,
}

impl ProcessRunResult {
    pub fn succeeded(&self) -> bool {
        self.exit_code == 0 && !self.timed_out
    }
}

/// Subprocess execution boundary (never invokes a shell; injectable for unit tests).
pub trait ProcessLaunching: Send + Sync {
    /// Launches `executable` directly with `arguments` and explicit `environment`.
    /// Returns `None` if the executable cannot be launched.
    fn run(
        &self,
        executable: &Path,
        arguments: &[String],
        environment: &BTreeMap<String, String>,
        timeout: Duration,
        output_limit: usize,
    ) -> Option<ProcessRunResult>;
}

/// Native OS direct-argv process launcher (POSIX `posix_spawn` + `poll`; Win32 `CreateProcessW` + Job Object).
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemProcessLauncher;

impl SystemProcessLauncher {
    pub const fn new() -> Self {
        Self
    }
}

impl ProcessLaunching for SystemProcessLauncher {
    fn run(
        &self,
        executable: &Path,
        arguments: &[String],
        environment: &BTreeMap<String, String>,
        timeout: Duration,
        output_limit: usize,
    ) -> Option<ProcessRunResult> {
        #[cfg(unix)]
        {
            unix_impl::run_process(executable, arguments, environment, timeout, output_limit)
        }
        #[cfg(windows)]
        {
            win_impl::run_process(executable, arguments, environment, timeout, output_limit)
        }
    }
}

#[cfg(unix)]
mod unix_impl {
    use std::collections::BTreeMap;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;
    use std::time::{Duration, Instant};

    use crate::platform::HostPlatformAdapter;

    use super::ProcessRunResult;

    fn set_cloexec(fd: libc::c_int) -> bool {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            flags >= 0 && libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) == 0
        }
    }

    fn set_nonblock(fd: libc::c_int) -> bool {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            flags >= 0 && libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == 0
        }
    }

    fn drain_fd(fd_slot: &mut libc::c_int, out: &mut Vec<u8>, limit: usize) {
        if *fd_slot < 0 {
            return;
        }
        let mut chunk = [0u8; 4096];
        loop {
            let n = unsafe {
                libc::read(
                    *fd_slot,
                    chunk.as_mut_ptr() as *mut libc::c_void,
                    chunk.len(),
                )
            };
            if n > 0 {
                let got = n as usize;
                if out.len() < limit {
                    let take = got.min(limit - out.len());
                    out.extend_from_slice(&chunk[..take]);
                }
                continue;
            }
            if n == 0 {
                unsafe {
                    libc::close(*fd_slot);
                }
                *fd_slot = -1;
                return;
            }
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if err == libc::EINTR {
                continue;
            }
            if err == libc::EAGAIN || err == libc::EWOULDBLOCK {
                return;
            }
            unsafe {
                libc::close(*fd_slot);
            }
            *fd_slot = -1;
            return;
        }
    }

    pub fn run_process(
        executable: &Path,
        arguments: &[String],
        environment: &BTreeMap<String, String>,
        timeout: Duration,
        output_limit: usize,
    ) -> Option<ProcessRunResult> {
        if executable.to_string_lossy().contains('\0')
            || arguments.iter().any(|a| a.contains('\0'))
            || environment
                .iter()
                .any(|(k, v)| k.is_empty() || k.contains('\0') || k.contains('=') || v.contains('\0'))
        {
            return None;
        }
        if !HostPlatformAdapter::is_executable_file(executable) {
            return None;
        }
        let c_exec = CString::new(executable.as_os_str().as_bytes()).ok()?;
        let mut c_args: Vec<CString> = Vec::with_capacity(arguments.len() + 1);
        c_args.push(c_exec.clone());
        for arg in arguments {
            c_args.push(CString::new(arg.as_bytes()).ok()?);
        }
        let mut argv: Vec<*mut libc::c_char> =
            c_args.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
        argv.push(ptr::null_mut());

        let mut c_envs: Vec<CString> = Vec::with_capacity(environment.len());
        for (k, v) in environment {
            c_envs.push(CString::new(format!("{k}={v}").as_bytes()).ok()?);
        }
        let mut envp: Vec<*mut libc::c_char> =
            c_envs.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
        envp.push(ptr::null_mut());

        let mut stdout_pipe = [-1 as libc::c_int; 2];
        let mut stderr_pipe = [-1 as libc::c_int; 2];
        if unsafe { libc::pipe(stdout_pipe.as_mut_ptr()) } != 0 {
            return None;
        }
        if unsafe { libc::pipe(stderr_pipe.as_mut_ptr()) } != 0 {
            unsafe {
                libc::close(stdout_pipe[0]);
                libc::close(stdout_pipe[1]);
            }
            return None;
        }

        if !set_cloexec(stdout_pipe[0])
            || !set_cloexec(stdout_pipe[1])
            || !set_cloexec(stderr_pipe[0])
            || !set_cloexec(stderr_pipe[1])
            || !set_nonblock(stdout_pipe[0])
            || !set_nonblock(stderr_pipe[0])
        {
            unsafe {
                libc::close(stdout_pipe[0]);
                libc::close(stdout_pipe[1]);
                libc::close(stderr_pipe[0]);
                libc::close(stderr_pipe[1]);
            }
            return None;
        }

        let devnull = unsafe { libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
        if devnull < 0 {
            unsafe {
                libc::close(stdout_pipe[0]);
                libc::close(stdout_pipe[1]);
                libc::close(stderr_pipe[0]);
                libc::close(stderr_pipe[1]);
            }
            return None;
        }

        let mut pid: libc::pid_t = -1;
        let spawn_rc = unsafe {
            let mut actions: libc::posix_spawn_file_actions_t = std::mem::zeroed();
            let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
            let actions_ok = libc::posix_spawn_file_actions_init(&mut actions) == 0;
            let attr_ok = libc::posix_spawnattr_init(&mut attr) == 0;
            let mut rc = -1;
            if actions_ok && attr_ok {
                let mut fa_rc = 0;
                fa_rc |= libc::posix_spawn_file_actions_adddup2(
                    &mut actions,
                    devnull,
                    libc::STDIN_FILENO,
                );
                fa_rc |= libc::posix_spawn_file_actions_adddup2(
                    &mut actions,
                    stdout_pipe[1],
                    libc::STDOUT_FILENO,
                );
                fa_rc |= libc::posix_spawn_file_actions_adddup2(
                    &mut actions,
                    stderr_pipe[1],
                    libc::STDERR_FILENO,
                );
                #[cfg(not(target_os = "macos"))]
                {
                    for &fd in &[
                        devnull,
                        stdout_pipe[0],
                        stdout_pipe[1],
                        stderr_pipe[0],
                        stderr_pipe[1],
                    ] {
                        if fd > 2 {
                            fa_rc |= libc::posix_spawn_file_actions_addclose(&mut actions, fd);
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                let flags: libc::c_short = (libc::POSIX_SPAWN_SETPGROUP
                    | libc::POSIX_SPAWN_SETSIGDEF
                    | libc::POSIX_SPAWN_CLOEXEC_DEFAULT)
                    as libc::c_short;
                #[cfg(not(target_os = "macos"))]
                let flags: libc::c_short =
                    (libc::POSIX_SPAWN_SETPGROUP | libc::POSIX_SPAWN_SETSIGDEF) as libc::c_short;
                let mut sigdef: libc::sigset_t = std::mem::zeroed();
                libc::sigemptyset(&mut sigdef);
                libc::sigaddset(&mut sigdef, libc::SIGPIPE);
                let mut attr_rc = 0;
                attr_rc |= libc::posix_spawnattr_setflags(&mut attr, flags);
                attr_rc |= libc::posix_spawnattr_setpgroup(&mut attr, 0);
                attr_rc |= libc::posix_spawnattr_setsigdefault(&mut attr, &sigdef);

                if fa_rc == 0 && attr_rc == 0 {
                    rc = libc::posix_spawn(
                        &mut pid,
                        c_exec.as_ptr(),
                        &actions,
                        &attr,
                        argv.as_ptr(),
                        envp.as_ptr(),
                    );
                }
            }
            if actions_ok {
                libc::posix_spawn_file_actions_destroy(&mut actions);
            }
            if attr_ok {
                libc::posix_spawnattr_destroy(&mut attr);
            }
            libc::close(devnull);
            libc::close(stdout_pipe[1]);
            libc::close(stderr_pipe[1]);
            rc
        };

        if spawn_rc != 0 || pid <= 0 {
            unsafe {
                libc::close(stdout_pipe[0]);
                libc::close(stderr_pipe[0]);
            }
            return None;
        }

        let mut out_fd = stdout_pipe[0];
        let mut err_fd = stderr_pipe[0];
        let mut out_buf = Vec::new();
        let mut err_buf = Vec::new();

        let deadline = Instant::now() + timeout;
        let mut kill_deadline: Option<Instant> = None;
        let mut abandon_deadline: Option<Instant> = None;
        let mut drain_deadline: Option<Instant> = None;

        let mut child_exited = false;
        let mut timed_out = false;
        let mut sent_term = false;
        let mut sent_kill = false;
        let mut exit_code: i32 = -1;

        loop {
            if !child_exited {
                let mut status: libc::c_int = 0;
                let waited = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
                if waited == pid {
                    child_exited = true;
                    if libc::WIFEXITED(status) {
                        exit_code = libc::WEXITSTATUS(status);
                    } else if libc::WIFSIGNALED(status) {
                        exit_code = 128 + libc::WTERMSIG(status);
                    } else {
                        exit_code = -1;
                    }
                    drain_deadline = Some(Instant::now() + Duration::from_millis(50));
                } else if waited < 0 {
                    let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
                    if err != libc::EINTR {
                        child_exited = true;
                        drain_deadline = Some(Instant::now() + Duration::from_millis(50));
                    }
                }
            }

            let now = Instant::now();
            if !child_exited {
                if !sent_term && now >= deadline {
                    timed_out = true;
                    sent_term = true;
                    unsafe {
                        let _ = libc::kill(-pid, libc::SIGTERM);
                        let _ = libc::kill(pid, libc::SIGTERM);
                    }
                    kill_deadline = Some(now + Duration::from_secs(3));
                } else if sent_term
                    && !sent_kill
                    && kill_deadline.map(|d| now >= d).unwrap_or(false)
                {
                    sent_kill = true;
                    unsafe {
                        let _ = libc::kill(-pid, libc::SIGKILL);
                        let _ = libc::kill(pid, libc::SIGKILL);
                    }
                    abandon_deadline = Some(now + Duration::from_secs(2));
                } else if sent_kill && abandon_deadline.map(|d| now >= d).unwrap_or(false) {
                    break;
                }
            }

            if child_exited {
                drain_fd(&mut out_fd, &mut out_buf, output_limit);
                drain_fd(&mut err_fd, &mut err_buf, output_limit);
                if out_fd < 0 && err_fd < 0 {
                    break;
                }
                if drain_deadline.map(|d| now >= d).unwrap_or(true) {
                    break;
                }
            }

            let mut pfds = [
                libc::pollfd {
                    fd: -1,
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: -1,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let mut nfds = 0usize;
            let mut out_idx = None;
            let mut err_idx = None;
            if out_fd >= 0 {
                out_idx = Some(nfds);
                pfds[nfds].fd = out_fd;
                nfds += 1;
            }
            if err_fd >= 0 {
                err_idx = Some(nfds);
                pfds[nfds].fd = err_fd;
                nfds += 1;
            }

            let next_target = if child_exited {
                drain_deadline.unwrap_or(now)
            } else if !sent_term {
                deadline
            } else if !sent_kill {
                kill_deadline.unwrap_or(now)
            } else {
                abandon_deadline.unwrap_or(now)
            };
            let rem_ms = next_target
                .saturating_duration_since(now)
                .as_millis()
                .min(25) as libc::c_int;

            if nfds > 0 {
                let pr = unsafe { libc::poll(pfds.as_mut_ptr(), nfds as libc::nfds_t, rem_ms) };
                if pr > 0 {
                    if let Some(i) = out_idx {
                        if pfds[i].revents != 0 {
                            drain_fd(&mut out_fd, &mut out_buf, output_limit);
                        }
                    }
                    if let Some(i) = err_idx {
                        if pfds[i].revents != 0 {
                            drain_fd(&mut err_fd, &mut err_buf, output_limit);
                        }
                    }
                }
            } else {
                let sleep_ms = if !child_exited && rem_ms == 0 {
                    5
                } else {
                    rem_ms as u64
                };
                std::thread::sleep(Duration::from_millis(sleep_ms));
            }
        }

        if !child_exited {
            let mut status: libc::c_int = 0;
            if unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) } == pid {
                if libc::WIFEXITED(status) {
                    exit_code = libc::WEXITSTATUS(status);
                } else if libc::WIFSIGNALED(status) {
                    exit_code = 128 + libc::WTERMSIG(status);
                }
            }
        }
        if out_fd >= 0 {
            unsafe {
                libc::close(out_fd);
            }
        }
        if err_fd >= 0 {
            unsafe {
                libc::close(err_fd);
            }
        }

        Some(ProcessRunResult {
            exit_code: if timed_out { -1 } else { exit_code },
            standard_output: String::from_utf8_lossy(&out_buf).into_owned(),
            standard_error: String::from_utf8_lossy(&err_buf).into_owned(),
            timed_out,
        })
    }
}

#[cfg(windows)]
mod win_impl {
    use std::collections::BTreeMap;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use windows::core::{w, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, SetHandleInformation, HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_READ, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::IO::CancelSynchronousIo;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Pipes::CreatePipe;
    use windows::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, ResumeThread, TerminateProcess,
        UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
        PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES,
        STARTUPINFOEXW, STARTUPINFOW,
    };

    use crate::platform::HostPlatformAdapter;

    use super::ProcessRunResult;

    fn append_quoted_arg(out: &mut Vec<u16>, arg: &[u16]) {
        let needs_quote = arg.is_empty()
            || arg.iter().any(|&c| {
                c == b' ' as u16
                    || c == b'\t' as u16
                    || c == b'\n' as u16
                    || c == 0x0B
                    || c == b'"' as u16
            });
        if !needs_quote {
            out.extend_from_slice(arg);
            return;
        }
        out.push(b'"' as u16);
        let mut backslashes = 0usize;
        for &ch in arg {
            if ch == b'\\' as u16 {
                backslashes += 1;
            } else if ch == b'"' as u16 {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push(b'\\' as u16);
                }
                out.push(b'"' as u16);
                backslashes = 0;
            } else {
                for _ in 0..backslashes {
                    out.push(b'\\' as u16);
                }
                backslashes = 0;
                out.push(ch);
            }
        }
        for _ in 0..(backslashes * 2) {
            out.push(b'\\' as u16);
        }
        out.push(b'"' as u16);
    }

    fn build_cmdline(wexec: &[u16], args: &[String]) -> Vec<u16> {
        let exec_no_nul = wexec.strip_suffix(&[0]).unwrap_or(wexec);
        let mut out = Vec::new();
        append_quoted_arg(&mut out, exec_no_nul);
        for arg in args {
            out.push(b' ' as u16);
            let wide: Vec<u16> = OsStr::new(arg).encode_wide().collect();
            append_quoted_arg(&mut out, &wide);
        }
        out.push(0);
        out
    }

    fn build_env_block(env: &BTreeMap<String, String>) -> Vec<u16> {
        if env.is_empty() {
            return vec![0u16, 0u16];
        }
        let mut pairs: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        pairs.sort_by(|(a, _), (b, _)| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()));
        let mut block = Vec::new();
        for (k, v) in pairs {
            block.extend(OsStr::new(&format!("{k}={v}")).encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    fn spawn_pipe_reader(handle: HANDLE, limit: usize) -> (thread::JoinHandle<Vec<u8>>, mpsc::Receiver<()>) {
        let raw_handle = handle.0 as usize;
        let (done_tx, done_rx) = mpsc::channel();
        let join = thread::spawn(move || {
            let h = HANDLE(raw_handle as *mut core::ffi::c_void);
            let mut out = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let mut got = 0u32;
                let ok = unsafe { ReadFile(h, Some(&mut chunk), Some(&mut got), None).is_ok() };
                if !ok || got == 0 {
                    break;
                }
                let n = got as usize;
                if out.len() < limit {
                    let take = n.min(limit - out.len());
                    out.extend_from_slice(&chunk[..take]);
                }
            }
            let _ = done_tx.send(());
            out
        });
        (join, done_rx)
    }

    pub fn run_process(
        executable: &Path,
        arguments: &[String],
        environment: &BTreeMap<String, String>,
        timeout: Duration,
        output_limit: usize,
    ) -> Option<ProcessRunResult> {
        if executable.to_string_lossy().contains('\0')
            || arguments.iter().any(|a| a.contains('\0'))
            || environment
                .iter()
                .any(|(k, v)| k.is_empty() || k.contains('\0') || k.contains('=') || v.contains('\0'))
        {
            return None;
        }
        if !HostPlatformAdapter::is_executable_file(executable) {
            return None;
        }
        let wexec = crate::platform::windows::path_to_wide(executable, false, true);
        let mut wcmdline = build_cmdline(&wexec, arguments);
        let wenv = build_env_block(environment);

        let sa_inherit = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: true.into(),
        };

        let h_null_in = unsafe {
            CreateFileW(
                w!("NUL"),
                FILE_GENERIC_READ.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                Some(&sa_inherit),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
            .ok()?
        };

        let mut h_out_read = HANDLE::default();
        let mut h_out_write = HANDLE::default();
        let mut h_err_read = HANDLE::default();
        let mut h_err_write = HANDLE::default();

        let pipes_ok = unsafe {
            CreatePipe(&mut h_out_read, &mut h_out_write, Some(&sa_inherit), 0).is_ok()
                && CreatePipe(&mut h_err_read, &mut h_err_write, Some(&sa_inherit), 0).is_ok()
                && SetHandleInformation(h_out_read, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0))
                    .is_ok()
                && SetHandleInformation(h_err_read, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0))
                    .is_ok()
        };
        if !pipes_ok {
            unsafe {
                let _ = CloseHandle(h_null_in);
                if !h_out_read.is_invalid() && !h_out_read.0.is_null() {
                    let _ = CloseHandle(h_out_read);
                }
                if !h_out_write.is_invalid() && !h_out_write.0.is_null() {
                    let _ = CloseHandle(h_out_write);
                }
                if !h_err_read.is_invalid() && !h_err_read.0.is_null() {
                    let _ = CloseHandle(h_err_read);
                }
                if !h_err_write.is_invalid() && !h_err_write.0.is_null() {
                    let _ = CloseHandle(h_err_write);
                }
            }
            return None;
        }

        let inherited = [h_null_in, h_out_write, h_err_write];
        let mut siex = STARTUPINFOEXW::default();
        siex.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        siex.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        siex.StartupInfo.hStdInput = h_null_in;
        siex.StartupInfo.hStdOutput = h_out_write;
        siex.StartupInfo.hStdError = h_err_write;

        let mut attr_size: usize = 0;
        let _ = unsafe { InitializeProcThreadAttributeList(None, 1, None, &mut attr_size) };
        let mut attr_storage: Vec<usize> =
            vec![0usize; attr_size.div_ceil(std::mem::size_of::<usize>())];
        let mut attr_ok = false;
        if attr_size > 0 {
            let list = LPPROC_THREAD_ATTRIBUTE_LIST(attr_storage.as_mut_ptr() as *mut _);
            if unsafe { InitializeProcThreadAttributeList(Some(list), 1, None, &mut attr_size) }
                .is_ok()
            {
                if unsafe {
                    UpdateProcThreadAttribute(
                        list,
                        0,
                        PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                        Some(inherited.as_ptr() as *const core::ffi::c_void),
                        std::mem::size_of_val(&inherited),
                        None,
                        None,
                    )
                }
                .is_ok()
                {
                    siex.lpAttributeList = list;
                    attr_ok = true;
                } else {
                    unsafe { DeleteProcThreadAttributeList(list) };
                }
            }
        }

        let mut creation_flags = CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
        if attr_ok {
            creation_flags |= EXTENDED_STARTUPINFO_PRESENT;
        } else {
            siex.StartupInfo.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        }

        let mut pi = PROCESS_INFORMATION::default();
        let created = unsafe {
            CreateProcessW(
                PCWSTR(wexec.as_ptr()),
                Some(PWSTR(wcmdline.as_mut_ptr())),
                None,
                None,
                true,
                creation_flags,
                Some(wenv.as_ptr() as *const core::ffi::c_void),
                PCWSTR::null(),
                &siex.StartupInfo,
                &mut pi,
            )
            .is_ok()
        };

        if attr_ok {
            unsafe { DeleteProcThreadAttributeList(siex.lpAttributeList) };
        }
        unsafe {
            let _ = CloseHandle(h_null_in);
            let _ = CloseHandle(h_out_write);
            let _ = CloseHandle(h_err_write);
        }

        if !created {
            unsafe {
                let _ = CloseHandle(h_out_read);
                let _ = CloseHandle(h_err_read);
            }
            return None;
        }

        let h_job = unsafe { CreateJobObjectW(None, PCWSTR::null()).ok() }.and_then(|job| {
            let mut jeli = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &jeli as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
                .is_ok()
                    && AssignProcessToJobObject(job, pi.hProcess).is_ok()
            };
            if ok {
                Some(job)
            } else {
                unsafe { let _ = CloseHandle(job); }
                None
            }
        });

        unsafe {
            ResumeThread(pi.hThread);
            let _ = CloseHandle(pi.hThread);
        }

        let (out_thread, out_done) = spawn_pipe_reader(h_out_read, output_limit);
        let (err_thread, err_done) = spawn_pipe_reader(h_err_read, output_limit);

        let wait_ms = timeout.as_millis().min(0x7FFF_FFFF) as u32;
        let wr = unsafe { WaitForSingleObject(pi.hProcess, wait_ms) };
        let mut timed_out = false;
        let mut exit_code: i32 = -1;
        if wr == WAIT_TIMEOUT {
            timed_out = true;
            if let Some(job) = h_job {
                let _ = unsafe { TerminateJobObject(job, 1) };
            }
            let _ = unsafe { TerminateProcess(pi.hProcess, 1) };
            let _ = unsafe { WaitForSingleObject(pi.hProcess, 2000) };
        } else if wr == WAIT_OBJECT_0 {
            let mut code = 0u32;
            if unsafe { GetExitCodeProcess(pi.hProcess, &mut code) }.is_ok() {
                exit_code = code as i32;
            }
        }

        unsafe {
            let _ = CloseHandle(pi.hProcess);
            if let Some(job) = h_job {
                let _ = CloseHandle(job);
            }
        }

        // Bounded drain: wait up to 50ms per pipe; cancel any stuck ReadFile cleanly.
        let out_bytes = finish_reader(out_thread, out_done, h_out_read);
        let err_bytes = finish_reader(err_thread, err_done, h_err_read);

        Some(ProcessRunResult {
            exit_code: if timed_out { -1 } else { exit_code },
            standard_output: String::from_utf8_lossy(&out_bytes).into_owned(),
            standard_error: String::from_utf8_lossy(&err_bytes).into_owned(),
            timed_out,
        })
    }

    fn finish_reader(
        handle: thread::JoinHandle<Vec<u8>>,
        done: mpsc::Receiver<()>,
        read_pipe: HANDLE,
    ) -> Vec<u8> {
        use std::os::windows::io::AsRawHandle;
        let done_signaled = done.recv_timeout(Duration::from_millis(50)).is_ok() || {
            let raw_thread = HANDLE(handle.as_raw_handle());
            let _ = unsafe { CancelSynchronousIo(raw_thread) };
            done.recv_timeout(Duration::from_millis(200)).is_ok()
        };
        if done_signaled {
            let bytes = handle.join().unwrap_or_default();
            unsafe {
                let _ = CloseHandle(read_pipe);
            }
            bytes
        } else {
            // Do NOT close `read_pipe` while the background thread may still be inside `ReadFile`.
            Vec::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::path::PathBuf;

    #[test]
    fn non_existent_and_directory_executables_return_none() {
        let launcher = SystemProcessLauncher::new();
        let tmp = std::env::temp_dir().join(format!(
            "aicl-rust-proc-nil-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&tmp);
        assert!(launcher
            .run(
                &tmp.join("does-not-exist"),
                &[],
                &BTreeMap::new(),
                Duration::from_secs(5),
                1024
            )
            .is_none());
        assert!(launcher
            .run(&tmp, &[], &BTreeMap::new(), Duration::from_secs(5), 1024)
            .is_none());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn captures_stdout_stderr_exit_code_and_isolated_env() {
        let launcher = SystemProcessLauncher::new();
        let mut env = BTreeMap::new();
        env.insert("AICL_RUST_ENV".to_string(), "isolated-ok".to_string());
        let res = launcher
            .run(
                Path::new("/bin/sh"),
                &[
                    "-c".to_string(),
                    "printf 'out:%s:%s' \"$1\" \"$AICL_RUST_ENV\"; printf 'err:%s' \"$2\" >&2; exit 7"
                        .to_string(),
                    "sh".to_string(),
                    "hello world; $(echo nope) \"quoted\"".to_string(),
                    "stderr-token".to_string(),
                ],
                &env,
                Duration::from_secs(5),
                4096,
            )
            .expect("should launch /bin/sh");

        assert!(!res.timed_out);
        assert_eq!(res.exit_code, 7);
        assert_eq!(
            res.standard_output,
            "out:hello world; $(echo nope) \"quoted\":isolated-ok"
        );
        assert_eq!(res.standard_error, "err:stderr-token");
    }

    #[cfg(unix)]
    #[test]
    fn truncates_large_output_without_deadlocking() {
        let launcher = SystemProcessLauncher::new();
        let mut env = BTreeMap::new();
        env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
        let res = launcher
            .run(
                Path::new("/bin/sh"),
                &[
                    "-c".to_string(),
                    "dd if=/dev/zero bs=1024 count=200 2>/dev/null | tr '\\0' 'A'".to_string(),
                ],
                &env,
                Duration::from_secs(10),
                1024,
            )
            .expect("should launch");

        assert!(res.succeeded());
        assert_eq!(res.standard_output.len(), 1024);
        assert!(res.standard_output.bytes().all(|b| b == b'A'));
    }

    #[cfg(unix)]
    #[test]
    fn timeout_terminates_process_and_inherited_writers_do_not_block() {
        let launcher = SystemProcessLauncher::new();
        let mut env = BTreeMap::new();
        env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());

        let timed = launcher
            .run(
                Path::new("/bin/sh"),
                &["-c".to_string(), "exec /bin/sleep 5".to_string()],
                &env,
                Duration::from_millis(150),
                1024,
            )
            .expect("should launch");
        assert!(timed.timed_out);
        assert_eq!(timed.exit_code, -1);

        let start = std::time::Instant::now();
        let inherited = launcher
            .run(
                Path::new("/bin/sh"),
                &[
                    "-c".to_string(),
                    "(/bin/sleep 3) & printf 'stdout'; printf 'stderr' >&2".to_string(),
                ],
                &env,
                Duration::from_secs(5),
                1024,
            )
            .expect("should launch");
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(inherited.succeeded());
        assert_eq!(inherited.standard_output, "stdout");
        assert_eq!(inherited.standard_error, "stderr");
    }

    #[cfg(windows)]
    #[test]
    fn windows_executes_process_with_arguments_and_env() {
        let launcher = SystemProcessLauncher::new();
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let cmd = PathBuf::from(format!(r"{root}\System32\cmd.exe"));
        let mut env = BTreeMap::new();
        env.insert("SystemRoot".to_string(), root.clone());
        env.insert("WINDIR".to_string(), root.clone());
        env.insert("COMSPEC".to_string(), format!(r"{root}\System32\cmd.exe"));
        env.insert("PATH".to_string(), format!(r"{root}\System32;{root}"));
        env.insert("AICL_RUST_ENV".to_string(), "win-isolated".to_string());

        let res = launcher
            .run(
                &cmd,
                &[
                    "/C".to_string(),
                    "echo out:%AICL_RUST_ENV% & echo err:token 1>&2 & exit /B 7".to_string(),
                ],
                &env,
                Duration::from_secs(10),
                4096,
            )
            .expect("should launch cmd.exe");

        assert!(!res.timed_out);
        assert_eq!(res.exit_code, 7);
        assert!(res.standard_output.contains("out:win-isolated"));
        assert!(res.standard_error.contains("err:token"));
    }
}
