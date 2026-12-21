use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::models::LocalizedMessage;
use crate::platform::{
    FileKind, HostPlatformAdapter, PathPlaceholder, PlatformAdapter, PlatformKind, PlatformPath,
};
use crate::uninstall::install_catalog::{ClientInstallSpec, InstallAppSpec};

/// 经白名单校验的 Windows 官方卸载向导步骤（从不经由 shell 执行，仅在白名单验证过的安装目录内启动官方卸载 `.exe`）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WindowsUninstallerStep {
    pub executable: PathBuf,
    pub arguments: Vec<String>,
    pub install_dir: PathBuf,
    pub verify_executables: Vec<String>,
}

impl WindowsUninstallerStep {
    /// 供 UI 展示与复制的命令行字符串（从不传给 shell 执行）。
    pub fn command_line(&self) -> String {
        let exe_str = PlatformPath::file_system_path(&self.executable);
        let quoted_exe = if exe_str.contains(' ') {
            format!("\"{exe_str}\"")
        } else {
            exe_str
        };
        if self.arguments.is_empty() {
            quoted_exe
        } else {
            let args: Vec<String> = self
                .arguments
                .iter()
                .map(|arg| {
                    if arg.contains(' ') && !(arg.starts_with('"') && arg.ends_with('"')) {
                        format!("\"{arg}\"")
                    } else {
                        arg.clone()
                    }
                })
                .collect();
            format!("{quoted_exe} {}", args.join(" "))
        }
    }
}

/// 官方 Windows 卸载向导的执行结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsUninstallerOutcome {
    pub success: bool,
    pub message: String,
    pub message_detail: Option<LocalizedMessage>,
}

/// 可注入的 Windows 官方卸载向导执行器（测试中可替换，避免弹出真实图形向导）。
pub trait WindowsUninstallerRunning: Send + Sync {
    fn run(
        &self,
        step: &WindowsUninstallerStep,
        platform: &dyn PlatformAdapter,
        is_cancelled: &dyn Fn() -> bool,
    ) -> WindowsUninstallerOutcome;
}

/// 真实 Windows 官方卸载向导执行器：
/// - 优先通过 Win32 Job Object 监控子进程树（覆盖 NSIS 自拷贝到 %TEMP%\Au_.exe 后主进程立刻退出的常见行为）；
/// - 遇 `ERROR_ELEVATION_REQUIRED (740)` 时自动通过 `ShellExecuteExW("runas")` 唤起原生 UAC 提权并等待结束；
/// - 向导结束后复核安装目录内白名单 `.exe` 是否已移除，避免用户在向导中点「取消」被误判为卸载成功。
pub struct SystemWindowsUninstallerRunner;

impl WindowsUninstallerRunning for SystemWindowsUninstallerRunner {
    fn run(
        &self,
        step: &WindowsUninstallerStep,
        platform: &dyn PlatformAdapter,
        is_cancelled: &dyn Fn() -> bool,
    ) -> WindowsUninstallerOutcome {
        if !is_valid_windows_uninstaller_step(step, platform) {
            return WindowsUninstallerOutcome {
                success: false,
                message: "官方卸载程序未通过安全校验，已拒绝执行".to_string(),
                message_detail: Some(LocalizedMessage::new(
                    "core.uninstall.nativeUninstallerRejected",
                )),
            };
        }
        #[cfg(target_os = "windows")]
        {
            execute_windows_uninstaller_wizard(step, platform, is_cancelled)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = is_cancelled;
            WindowsUninstallerOutcome {
                success: false,
                message: "当前平台不支持 Windows 官方卸载向导".to_string(),
                message_detail: Some(LocalizedMessage::new(
                    "core.uninstall.nativeUninstallerRejected",
                )),
            }
        }
    }
}

/// 严格复核 `WindowsUninstallerStep`：卸载程序必须是普通 `.exe` 文件、位于经过安全校验的安装目录内、
/// 命名符合官方卸载器特征且参数不含 shell 元字符或控制字符。
pub fn is_valid_windows_uninstaller_step(
    step: &WindowsUninstallerStep,
    platform: &dyn PlatformAdapter,
) -> bool {
    if platform.platform() != PlatformKind::Windows {
        return false;
    }
    if step.verify_executables.is_empty() {
        return false;
    }
    if !is_safe_windows_app_install_dir(&step.install_dir, platform) {
        return false;
    }
    let exe_norm = PlatformPath::normalize_path(&step.executable);
    let dir_norm = PlatformPath::normalize_path(&step.install_dir);
    if !PlatformPath::is_equal_or_descendant(&exe_norm, &dir_norm, true) {
        return false;
    }
    let exe_name = PlatformPath::last_path_component(&exe_norm).to_lowercase();
    if !exe_name.ends_with(".exe") || SYSTEM_UNINSTALL_HELPERS.contains(&exe_name.as_str()) {
        return false;
    }
    let is_squirrel_uninstall = exe_name == "update.exe"
        && step
            .arguments
            .iter()
            .any(|a| a.eq_ignore_ascii_case("--uninstall"));
    if !exe_name.contains("uninst") && !is_squirrel_uninstall {
        return false;
    }
    if step
        .arguments
        .iter()
        .any(|arg| !is_safe_uninstaller_argument(arg))
    {
        return false;
    }
    match platform.identity(&step.executable) {
        Ok(id) if id.kind == FileKind::Regular => {}
        _ => return false,
    }
    let resolved_dir = PlatformPath::normalize_path(&platform.resolve_symlinks(&step.install_dir));
    let resolved_exe = PlatformPath::normalize_path(&platform.resolve_symlinks(&step.executable));
    PlatformPath::is_equal_or_descendant(&resolved_exe, &resolved_dir, true)
}

fn is_safe_uninstaller_argument(arg: &str) -> bool {
    if arg.is_empty() || arg.len() > 260 {
        return false;
    }
    !arg.chars().any(|c| {
        c.is_control()
            || matches!(c, '|' | '&' | ';' | '<' | '>' | '`' | '$')
    })
}

#[cfg(target_os = "windows")]
fn execute_windows_uninstaller_wizard(
    step: &WindowsUninstallerStep,
    platform: &dyn PlatformAdapter,
    is_cancelled: &dyn Fn() -> bool,
) -> WindowsUninstallerOutcome {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::process::Command;
    use std::time::{Duration, Instant};

    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        QueryInformationJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    };
    use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};

    const ERROR_ELEVATION_REQUIRED: i32 = 740;
    const ERROR_CANCELLED: u32 = 1223;
    const SW_SHOWNORMAL: i32 = 1;
    const MAX_WIZARD_WAIT: Duration = Duration::from_secs(10 * 60);

    // 不以 install_dir 作为工作目录，避免进程句柄锁住安装目录导致 NSIS/Inno Setup 无法删除空目录本身。
    let safe_work_dir = std::env::temp_dir();
    let spawn_result = Command::new(&step.executable)
        .args(&step.arguments)
        .current_dir(&safe_work_dir)
        .spawn();

    match spawn_result {
        Ok(mut child) => {
            // 将子进程加入 Job Object，以跟踪 NSIS 自拷贝出的临时向导子进程（%TEMP%\Au_.exe）。
            let job = unsafe { CreateJobObjectW(None, PCWSTR::null()) }.ok();
            let job_attached = if let Some(job_handle) = job {
                let proc_handle = HANDLE(child.as_raw_handle());
                unsafe { AssignProcessToJobObject(job_handle, proc_handle).is_ok() }
            } else {
                false
            };

            let start = Instant::now();
            let mut primary_exited = false;
            let mut primary_status_ok = true;
            let mut timed_out = false;
            let mut cancelled = false;

            loop {
                if is_cancelled() {
                    cancelled = true;
                    break;
                }
                if start.elapsed() >= MAX_WIZARD_WAIT {
                    timed_out = true;
                    break;
                }
                if !primary_exited {
                    if let Ok(Some(status)) = child.try_wait() {
                        primary_exited = true;
                        primary_status_ok = status.success();
                        if !job_attached {
                            break;
                        }
                    }
                }
                if primary_exited && job_attached {
                    if let Some(job_handle) = job {
                        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                        let ok = unsafe {
                            QueryInformationJobObject(
                                Some(job_handle),
                                JobObjectBasicAccountingInformation,
                                &mut info as *mut _ as *mut _,
                                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                                None,
                            )
                            .is_ok()
                        };
                        if !ok || info.ActiveProcesses == 0 {
                            break;
                        }
                    } else {
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(200));
            }

            if let Some(job_handle) = job {
                unsafe {
                    let _ = CloseHandle(job_handle);
                }
            }

            if cancelled {
                return WindowsUninstallerOutcome {
                    success: false,
                    message: "卸载操作已取消".to_string(),
                    message_detail: Some(LocalizedMessage::new(
                        "core.uninstall.nativeUninstallerCancelled",
                    )),
                };
            }
            if timed_out {
                return WindowsUninstallerOutcome {
                    success: false,
                    message: "等待官方卸载向导超时，请确认向导是否仍处于打开状态".to_string(),
                    message_detail: Some(LocalizedMessage::new(
                        "core.uninstall.nativeUninstallerTimeout",
                    )),
                };
            }

            // 稍作短暂等待，让 NSIS 临时自删除线程收尾后再检查主程序是否已移除。
            for _ in 0..10 {
                if !directory_has_whitelisted_exe(&step.install_dir, &step.verify_executables, platform) {
                    return WindowsUninstallerOutcome {
                        success: true,
                        message: "官方卸载向导已完成".to_string(),
                        message_detail: Some(LocalizedMessage::new(
                            "core.uninstall.nativeUninstallerSucceeded",
                        )),
                    };
                }
                std::thread::sleep(Duration::from_millis(200));
            }

            let _ = primary_status_ok;
            WindowsUninstallerOutcome {
                success: false,
                message: "官方卸载向导已取消或未完成，应用本体仍在原位置".to_string(),
                message_detail: Some(LocalizedMessage::new(
                    "core.uninstall.nativeUninstallerCancelled",
                )),
            }
        }
        Err(err) if err.raw_os_error() == Some(ERROR_ELEVATION_REQUIRED) => {
            // 位于 Program Files 等需要管理员权限的卸载程序：调用 ShellExecuteExW("runas") 触发标准 UAC。
            let to_wide = |s: &str| -> Vec<u16> {
                OsString::from(s).encode_wide().chain(Some(0)).collect()
            };
            let exe_wide = to_wide(&PlatformPath::file_system_path(&step.executable));
            let dir_wide = to_wide(&PlatformPath::file_system_path(&safe_work_dir));
            let params_str = step
                .arguments
                .iter()
                .map(|a| {
                    if a.contains(' ') && !(a.starts_with('"') && a.ends_with('"')) {
                        format!("\"{a}\"")
                    } else {
                        a.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join(" ");
            let params_wide = to_wide(&params_str);

            let mut sei = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_NOCLOSEPROCESS,
                lpVerb: w!("runas"),
                lpFile: PCWSTR(exe_wide.as_ptr()),
                lpParameters: if params_str.is_empty() {
                    PCWSTR::null()
                } else {
                    PCWSTR(params_wide.as_ptr())
                },
                lpDirectory: PCWSTR(dir_wide.as_ptr()),
                nShow: SW_SHOWNORMAL,
                ..Default::default()
            };

            let launched = unsafe { ShellExecuteExW(&mut sei).is_ok() };
            if !launched {
                let code = unsafe { GetLastError().0 };
                if code == ERROR_CANCELLED {
                    return WindowsUninstallerOutcome {
                        success: false,
                        message: "已取消管理员授权，未执行官方卸载向导".to_string(),
                        message_detail: Some(LocalizedMessage::new(
                            "core.uninstall.nativeUninstallerCancelled",
                        )),
                    };
                }
                return WindowsUninstallerOutcome {
                    success: false,
                    message: format!("无法启动官方卸载向导（错误码 {code}）"),
                    message_detail: Some(LocalizedMessage::new(
                        "core.uninstall.nativeUninstallerFailed",
                    )),
                };
            }

            let start = Instant::now();
            if !sei.hProcess.is_invalid() {
                loop {
                    if is_cancelled() || start.elapsed() >= MAX_WIZARD_WAIT {
                        break;
                    }
                    let wait = unsafe { WaitForSingleObject(sei.hProcess, 250) };
                    if wait == WAIT_OBJECT_0 {
                        let mut _code: u32 = 0;
                        unsafe {
                            let _ = GetExitCodeProcess(sei.hProcess, &mut _code);
                        }
                        break;
                    }
                }
                unsafe {
                    let _ = CloseHandle(sei.hProcess);
                }
            }

            // 提权进程如果是 NSIS，主进程退出后向导子进程仍可能短暂运行；给一点时间复核主程序是否消失。
            for _ in 0..15 {
                if !directory_has_whitelisted_exe(&step.install_dir, &step.verify_executables, platform) {
                    return WindowsUninstallerOutcome {
                        success: true,
                        message: "官方卸载向导已完成".to_string(),
                        message_detail: Some(LocalizedMessage::new(
                            "core.uninstall.nativeUninstallerSucceeded",
                        )),
                    };
                }
                std::thread::sleep(Duration::from_millis(300));
            }

            WindowsUninstallerOutcome {
                success: false,
                message: "官方卸载向导已取消或未完成，应用本体仍在原位置".to_string(),
                message_detail: Some(LocalizedMessage::new(
                    "core.uninstall.nativeUninstallerCancelled",
                )),
            }
        }
        Err(err) => WindowsUninstallerOutcome {
            success: false,
            message: format!("无法启动官方卸载向导：{err}"),
            message_detail: Some(LocalizedMessage::new(
                "core.uninstall.nativeUninstallerFailed",
            )),
        },
    }
}

/// Windows 注册表 `Uninstall` 项的只读摘要。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsUninstallRegistryEntry {
    pub display_name: String,
    pub install_location: String,
    pub display_icon: String,
    pub uninstall_string: String,
}

/// 可注入的 Windows 注册表卸载项来源，便于在跨平台测试中无副作用地验证匹配与安全拒绝逻辑。
pub trait WindowsUninstallRegistryListing: Send + Sync {
    fn list_entries(&self) -> Vec<WindowsUninstallRegistryEntry>;
}

/// 读取本机 Windows `Uninstall` 注册表（仅在真实用户主目录运行，隔离 `AI_CLEANER_HOME` 与测试沙箱）。
pub struct SystemWindowsUninstallRegistry {
    platform: Arc<dyn PlatformAdapter>,
}

impl SystemWindowsUninstallRegistry {
    pub fn new(platform: Arc<dyn PlatformAdapter>) -> Self {
        Self { platform }
    }

    pub(crate) fn is_real_windows_host(platform: &dyn PlatformAdapter) -> bool {
        if platform.platform() != PlatformKind::Windows {
            return false;
        }
        if std::env::var_os("AI_CLEANER_HOME").is_some() {
            return false;
        }
        let host = HostPlatformAdapter::new();
        if host.platform() != PlatformKind::Windows {
            return false;
        }
        let current_home = PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&platform.home_directory()),
            true,
        );
        let host_home = PlatformPath::comparison_key(
            &PlatformPath::normalize_path(&host.home_directory()),
            true,
        );
        !current_home.is_empty() && current_home == host_home
    }
}

impl WindowsUninstallRegistryListing for SystemWindowsUninstallRegistry {
    fn list_entries(&self) -> Vec<WindowsUninstallRegistryEntry> {
        if !Self::is_real_windows_host(self.platform.as_ref()) {
            return Vec::new();
        }
        #[cfg(target_os = "windows")]
        {
            read_host_uninstall_registry()
        }
        #[cfg(not(target_os = "windows"))]
        {
            Vec::new()
        }
    }
}

#[cfg(target_os = "windows")]
fn read_host_uninstall_registry() -> Vec<WindowsUninstallRegistryEntry> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        OsString::from(s).encode_wide().chain(Some(0)).collect()
    }

    fn query_reg_string(key: HKEY, name: &str) -> String {
        let wide_name = to_wide(name);
        let mut value_type = REG_VALUE_TYPE(0);
        let mut byte_len: u32 = 0;
        let status = unsafe {
            RegQueryValueExW(
                key,
                PCWSTR(wide_name.as_ptr()),
                None,
                Some(&mut value_type),
                None,
                Some(&mut byte_len),
            )
        };
        if status != ERROR_SUCCESS
            || byte_len == 0
            || (value_type != REG_SZ && value_type != REG_EXPAND_SZ)
        {
            return String::new();
        }
        let u16_len = (byte_len as usize).div_ceil(2);
        let mut buf: Vec<u16> = vec![0; u16_len];
        let mut actual_len = (buf.len() * 2) as u32;
        let status = unsafe {
            RegQueryValueExW(
                key,
                PCWSTR(wide_name.as_ptr()),
                None,
                Some(&mut value_type),
                Some(buf.as_mut_ptr() as *mut u8),
                Some(&mut actual_len),
            )
        };
        if status != ERROR_SUCCESS {
            return String::new();
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        OsString::from_wide(&buf[..end])
            .to_string_lossy()
            .trim()
            .to_string()
    }

    let roots: &[(HKEY, &str)] = &[
        (
            HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
    ];

    let mut out = Vec::new();
    for &(hive, subkey_path) in roots {
        let wide_path = to_wide(subkey_path);
        let mut parent_key = HKEY::default();
        let open_status = unsafe {
            RegOpenKeyExW(
                hive,
                PCWSTR(wide_path.as_ptr()),
                Some(0),
                KEY_READ,
                &mut parent_key,
            )
        };
        if open_status != ERROR_SUCCESS {
            continue;
        }

        let mut index: u32 = 0;
        let mut name_buf: Vec<u16> = vec![0; 512];
        loop {
            let mut name_len = name_buf.len() as u32;
            let enum_status = unsafe {
                RegEnumKeyExW(
                    parent_key,
                    index,
                    Some(PWSTR(name_buf.as_mut_ptr())),
                    &mut name_len,
                    None,
                    None,
                    None,
                    None,
                )
            };
            index += 1;
            if enum_status == ERROR_NO_MORE_ITEMS {
                break;
            }
            if enum_status == ERROR_MORE_DATA {
                continue;
            }
            if enum_status != ERROR_SUCCESS || name_len == 0 {
                continue;
            }

            let sub_name = OsString::from_wide(&name_buf[..name_len as usize]);
            let wide_sub: Vec<u16> = sub_name.encode_wide().chain(Some(0)).collect();
            let mut item_key = HKEY::default();
            let item_status = unsafe {
                RegOpenKeyExW(
                    parent_key,
                    PCWSTR(wide_sub.as_ptr()),
                    Some(0),
                    KEY_READ,
                    &mut item_key,
                )
            };
            if item_status != ERROR_SUCCESS {
                continue;
            }

            let entry = WindowsUninstallRegistryEntry {
                display_name: query_reg_string(item_key, "DisplayName"),
                install_location: query_reg_string(item_key, "InstallLocation"),
                display_icon: query_reg_string(item_key, "DisplayIcon"),
                uninstall_string: query_reg_string(item_key, "UninstallString"),
            };
            unsafe {
                let _ = RegCloseKey(item_key);
            }

            if !entry.install_location.is_empty()
                || !entry.display_icon.is_empty()
                || !entry.uninstall_string.is_empty()
            {
                out.push(entry);
            }
        }

        unsafe {
            let _ = RegCloseKey(parent_key);
        }
    }
    out
}

const GENERIC_PROCESS_NAMES: &[&str] = &[
    "node",
    "python",
    "python3",
    "electron",
    "cmd",
    "powershell",
    "pwsh",
    "update",
    "uninstall",
    "setup",
    "helper",
    "crashpad_handler",
    "msiexec",
    "rundll32",
    "explorer",
];

const SYSTEM_UNINSTALL_HELPERS: &[&str] = &[
    "msiexec.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "rundll32.exe",
    "control.exe",
    "explorer.exe",
    "wscript.exe",
    "cscript.exe",
];

/// 按白名单为每个 Windows 客户端的 `InstallAppSpec` 补充真实安装目录（支持自定义盘符、`Program Files` 与注册表项）。
/// 返回 `profile_id -> (app_id -> Vec<PathBuf>)`，仅包含未在静态 `app.paths` 中且通过目录安全与主程序 `.exe` 验证的新路径。
pub fn discover_windows_app_paths(
    specs: &HashMap<String, ClientInstallSpec>,
    platform: &dyn PlatformAdapter,
    registry_entries: &[WindowsUninstallRegistryEntry],
) -> HashMap<String, HashMap<String, Vec<PathBuf>>> {
    if platform.platform() != PlatformKind::Windows {
        return HashMap::new();
    }

    // 收集注册表候选目录（去重，大小写不敏感）。
    let mut registry_dirs: Vec<PathBuf> = Vec::new();
    let mut seen_reg_dirs: HashSet<String> = HashSet::new();
    for entry in registry_entries {
        for candidate in candidate_dirs_from_registry_entry(entry) {
            let norm = PlatformPath::normalize_path(&candidate);
            let key = PlatformPath::comparison_key(&norm, true);
            if seen_reg_dirs.insert(key) {
                registry_dirs.push(PlatformPath::to_path_buf(&norm));
            }
        }
    }

    // 仅在真实 Windows 宿主下额外探测 %ProgramFiles% 与 %ProgramFiles(x86)%。
    let program_files_roots = if SystemWindowsUninstallRegistry::is_real_windows_host(platform) {
        standard_program_files_roots()
    } else {
        Vec::new()
    };

    // 记录所有静态声明的 app 路径，避免重复添加或跨客户端误抢。
    let mut static_paths_by_owner: HashMap<String, (String, String)> = HashMap::new();
    for (profile_id, spec) in specs {
        for app in &spec.apps {
            for p in &app.paths {
                let key = PlatformPath::comparison_key(&PlatformPath::normalize_path(p), true);
                static_paths_by_owner
                    .entry(key)
                    .or_insert_with(|| (profile_id.clone(), app.id.clone()));
            }
        }
    }

    let mut discovered: HashMap<String, HashMap<String, Vec<PathBuf>>> = HashMap::new();
    let mut claimed_dirs: HashSet<String> = HashSet::new();

    // 确定性遍历顺序：按 profile_id 与 app.id 排序。
    let mut ordered_profiles: Vec<(&String, &ClientInstallSpec)> = specs.iter().collect();
    ordered_profiles.sort_by(|a, b| a.0.cmp(b.0));

    for (profile_id, spec) in ordered_profiles {
        for app in &spec.apps {
            let exe_names = whitelisted_exe_names(app);
            if exe_names.is_empty() {
                continue;
            }
            let existing_keys: HashSet<String> = app
                .paths
                .iter()
                .map(|p| PlatformPath::comparison_key(&PlatformPath::normalize_path(p), true))
                .collect();

            let mut candidate_dirs: Vec<PathBuf> = Vec::new();
            let mut local_seen: HashSet<String> = HashSet::new();

            // 1. 注册表候选目录
            for dir in &registry_dirs {
                let key = PlatformPath::comparison_key(&PlatformPath::normalize_path(dir), true);
                if local_seen.insert(key) {
                    candidate_dirs.push(dir.clone());
                }
            }

            // 2. 标准 Program Files / Program Files (x86) 回退（复用白名单 app 文件夹名）
            if !program_files_roots.is_empty() {
                for folder_name in whitelisted_folder_names(app) {
                    for root in &program_files_roots {
                        let candidate = root.join(&folder_name);
                        let norm = PlatformPath::normalize_path(&candidate);
                        let key = PlatformPath::comparison_key(&norm, true);
                        if local_seen.insert(key) {
                            candidate_dirs.push(PlatformPath::to_path_buf(&norm));
                        }
                    }
                }
            }

            for dir in candidate_dirs {
                let norm = PlatformPath::normalize_path(&dir);
                let key = PlatformPath::comparison_key(&norm, true);
                if existing_keys.contains(&key) || claimed_dirs.contains(&key) {
                    continue;
                }
                if let Some((owner_profile, _)) = static_paths_by_owner.get(&key) {
                    if owner_profile != profile_id {
                        continue;
                    }
                }
                if !is_safe_windows_app_install_dir(&dir, platform) {
                    continue;
                }
                if !directory_has_whitelisted_exe(&dir, &exe_names, platform) {
                    continue;
                }

                claimed_dirs.insert(key);
                discovered
                    .entry(profile_id.clone())
                    .or_default()
                    .entry(app.id.clone())
                    .or_default()
                    .push(PlatformPath::to_path_buf(&norm));
            }
        }
    }

    discovered
}

fn standard_program_files_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    for env_key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(raw) = std::env::var_os(env_key) {
            let trimmed = raw.to_string_lossy().trim().to_string();
            if trimmed.is_empty() {
                continue;
            }
            let norm = PlatformPath::normalize(&trimmed);
            if norm.is_empty() || !is_windows_drive_path(&norm) {
                continue;
            }
            let key = PlatformPath::comparison_key(&norm, true);
            if seen.insert(key) {
                roots.push(PlatformPath::to_path_buf(&norm));
            }
        }
    }
    roots
}

fn whitelisted_exe_names(app: &InstallAppSpec) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in &app.process_names {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let stem = trimmed
            .strip_suffix(".exe")
            .or_else(|| trimmed.strip_suffix(".EXE"))
            .unwrap_or(trimmed);
        let lower_stem = stem.to_lowercase();
        if lower_stem.is_empty()
            || GENERIC_PROCESS_NAMES.contains(&lower_stem.as_str())
            || stem.contains('/')
            || stem.contains('\\')
            || stem.contains("..")
        {
            continue;
        }
        let exe = format!("{stem}.exe");
        let lower_exe = exe.to_lowercase();
        if seen.insert(lower_exe) {
            out.push(exe);
        }
    }
    out
}

fn whitelisted_folder_names(app: &InstallAppSpec) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in &app.paths {
        let norm = PlatformPath::normalize_path(p);
        let last = PlatformPath::last_path_component(&norm);
        if !last.is_empty() && seen.insert(last.to_lowercase()) {
            out.push(last.to_string());
        }
    }
    out
}

pub(crate) fn candidate_dirs_from_registry_entry(
    entry: &WindowsUninstallRegistryEntry,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(dir) = extract_dir_from_install_location(&entry.install_location) {
        out.push(dir);
    }
    if let Some(dir) = extract_dir_from_display_icon(&entry.display_icon) {
        out.push(dir);
    }
    if let Some(dir) = extract_dir_from_uninstall_string(&entry.uninstall_string) {
        out.push(dir);
    }
    out
}

fn extract_dir_from_install_location(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }
    let norm = PlatformPath::normalize(trimmed);
    if !is_windows_drive_path(&norm) || PlatformPath::is_root(&norm) {
        return None;
    }
    Some(PlatformPath::to_path_buf(&norm))
}

fn extract_dir_from_display_icon(raw: &str) -> Option<PathBuf> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // 去掉结尾的 `,0` 或 `,-101` 图标索引。
    if let Some(comma_idx) = s.rfind(',') {
        let suffix = s[comma_idx + 1..].trim();
        if !suffix.is_empty()
            && suffix
                .strip_prefix('-')
                .unwrap_or(suffix)
                .bytes()
                .all(|b| b.is_ascii_digit())
        {
            s = s[..comma_idx].trim();
        }
    }
    let unquoted = s.trim_matches('"').trim();
    if unquoted.is_empty() {
        return None;
    }
    let lower = unquoted.to_lowercase();
    if !(lower.ends_with(".exe") || lower.ends_with(".ico")) {
        return None;
    }
    let norm = PlatformPath::normalize(unquoted);
    if !is_windows_drive_path(&norm) {
        return None;
    }
    let file_name = PlatformPath::last_path_component(&norm).to_lowercase();
    if SYSTEM_UNINSTALL_HELPERS.contains(&file_name.as_str()) {
        return None;
    }
    let parent = PlatformPath::parent(&norm)?;
    if parent.is_empty() || PlatformPath::is_root(&parent) {
        return None;
    }
    Some(PlatformPath::to_path_buf(&parent))
}

fn extract_dir_from_uninstall_string(raw: &str) -> Option<PathBuf> {
    let (exe_path, _) = parse_windows_uninstall_command(raw)?;
    let norm = PlatformPath::normalize_path(&exe_path);
    let parent = PlatformPath::parent(&norm)?;
    if parent.is_empty() || PlatformPath::is_root(&parent) {
        return None;
    }
    Some(PlatformPath::to_path_buf(&parent))
}

fn is_windows_drive_path(normalized: &str) -> bool {
    let bytes = normalized.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'/'
}

/// 严格校验候选安装目录：拒绝系统目录、共享容器根目录、个人文档目录、CLI bin 目录与符号链接/重解析点。
pub(crate) fn is_safe_windows_app_install_dir(
    dir: &Path,
    platform: &dyn PlatformAdapter,
) -> bool {
    let norm = PlatformPath::normalize_path(dir);
    if !is_windows_drive_path(&norm) || PlatformPath::is_root(&norm) {
        return false;
    }
    let lower = norm.to_lowercase();
    let after_drive = &lower[3..]; // 去掉 `c:/`

    // 拒绝任何盘符下的 Windows 系统目录或共享容器根目录。
    const BLOCKED_SUBTREE_PREFIXES: &[&str] = &[
        "windows",
        "$recycle.bin",
        "system volume information",
        "recovery",
        "boot",
        "program files/windowsapps",
    ];
    for prefix in BLOCKED_SUBTREE_PREFIXES {
        if after_drive == *prefix || after_drive.starts_with(&format!("{prefix}/")) {
            return false;
        }
    }

    const BLOCKED_EXACT_DIRS: &[&str] = &[
        "program files",
        "program files (x86)",
        "programdata",
        "users",
        "temp",
        "tmp",
    ];
    if BLOCKED_EXACT_DIRS.contains(&after_drive) {
        return false;
    }

    // 拒绝 Program Files / Program Files (x86) 下的系统内置目录。
    for pf in ["program files/", "program files (x86)/"] {
        if let Some(rest) = after_drive.strip_prefix(pf) {
            let first = rest.split('/').next().unwrap_or("");
            if matches!(
                first,
                "" | "windowsapps"
                    | "modifiablewindowsapps"
                    | "common files"
                    | "internet explorer"
                    | "reference assemblies"
                    | "msbuild"
            ) || first.starts_with("windows")
                || first.starts_with("microsoft")
            {
                return false;
            }
        }
    }

    // 拒绝用户主目录、AppData 共享容器、个人目录与 CLI bin 目录。
    let home_lower = PlatformPath::normalize_path(&platform.home_directory()).to_lowercase();
    if !home_lower.is_empty() {
        let blocked_exact_home = [
            home_lower.clone(),
            format!("{home_lower}/appdata"),
            format!("{home_lower}/appdata/local"),
            format!("{home_lower}/appdata/local/programs"),
            format!("{home_lower}/appdata/roaming"),
            format!("{home_lower}/appdata/roaming/npm"),
            format!("{home_lower}/.local"),
            format!("{home_lower}/.local/bin"),
            format!("{home_lower}/scoop"),
            format!("{home_lower}/scoop/shims"),
        ];
        if blocked_exact_home.iter().any(|b| lower == *b) {
            return false;
        }
        for personal in [
            "desktop",
            "documents",
            "downloads",
            "pictures",
            "videos",
            "music",
            "onedrive",
            "appdata/local/microsoft/winget/links",
        ] {
            let subtree = format!("{home_lower}/{personal}");
            if lower == subtree || lower.starts_with(&format!("{subtree}/")) {
                return false;
            }
        }
    }

    if let Some(local_app_data) = platform.resolve(PathPlaceholder::LocalAppData) {
        let local_lower = PlatformPath::normalize_path(&local_app_data).to_lowercase();
        if lower == local_lower || lower == format!("{local_lower}/programs") {
            return false;
        }
    }

    // 必须是实际存在的真实目录（拒绝符号链接 / Junction / 重解析点）。
    match platform.identity(dir) {
        Ok(id) => id.kind == FileKind::Directory,
        Err(_) => false,
    }
}

fn directory_has_whitelisted_exe(
    dir: &Path,
    exe_names: &[String],
    platform: &dyn PlatformAdapter,
) -> bool {
    let Ok(children) = platform.contents_of_directory(dir) else {
        return false;
    };

    let lower_targets: HashSet<String> = exe_names.iter().map(|e| e.to_lowercase()).collect();
    let mut has_squirrel_updater = false;
    let mut squirrel_app_dirs: Vec<PathBuf> = Vec::new();

    for child in children {
        let norm = PlatformPath::normalize_path(&child);
        let name_lower = PlatformPath::last_path_component(&norm).to_lowercase();
        if lower_targets.contains(&name_lower) {
            if let Ok(id) = platform.identity(&child) {
                if id.kind == FileKind::Regular {
                    return true;
                }
            }
        }
        if name_lower == "update.exe" {
            if let Ok(id) = platform.identity(&child) {
                if id.kind == FileKind::Regular {
                    has_squirrel_updater = true;
                }
            }
        } else if name_lower.starts_with("app-") {
            if let Ok(id) = platform.identity(&child) {
                if id.kind == FileKind::Directory {
                    squirrel_app_dirs.push(child);
                }
            }
        }
    }

    // Squirrel 安装布局（如 %LOCALAPPDATA%\AnthropicClaude\app-x.y.z\claude.exe）。
    if has_squirrel_updater {
        for app_dir in squirrel_app_dirs {
            if let Ok(sub_children) = platform.contents_of_directory(&app_dir) {
                for sub in sub_children {
                    let sub_name =
                        PlatformPath::last_path_component(&PlatformPath::normalize_path(&sub))
                            .to_lowercase();
                    if lower_targets.contains(&sub_name) {
                        if let Ok(id) = platform.identity(&sub) {
                            if id.kind == FileKind::Regular {
                                return true;
                            }
                        }
                    }
                }
            }
        }
    }

    false
}

/// 解析 Windows 注册表 `UninstallString` 为 `(executable, arguments)`（不经由 shell，严格拒绝元字符与系统解释器）。
pub(crate) fn parse_windows_uninstall_command(raw: &str) -> Option<(PathBuf, Vec<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (exe_str, rest) = if let Some(after_quote) = trimmed.strip_prefix('"') {
        let end_quote = after_quote.find('"')?;
        let exe = after_quote[..end_quote].trim();
        let tail = after_quote[end_quote + 1..].trim();
        (exe, tail)
    } else {
        // 使用 ASCII 小写化以保证字节偏移与原始 UTF-8 字符串严格一致，避免非 ASCII 字符触发切片越界。
        let lower = trimmed.to_ascii_lowercase();
        let exe_pos = lower.find(".exe")?;
        let end = exe_pos + 4;
        if let Some(next_ch) = trimmed[end..].chars().next() {
            if !next_ch.is_whitespace() {
                return None;
            }
        }
        (trimmed[..end].trim(), trimmed[end..].trim())
    };

    if !exe_str.to_lowercase().ends_with(".exe") {
        return None;
    }
    let norm = PlatformPath::normalize(exe_str);
    if !is_windows_drive_path(&norm) {
        return None;
    }
    let file_name = PlatformPath::last_path_component(&norm).to_lowercase();
    if SYSTEM_UNINSTALL_HELPERS.contains(&file_name.as_str()) {
        return None;
    }

    let args = split_windows_args(rest)?;
    if args.iter().any(|a| !is_safe_uninstaller_argument(a)) {
        return None;
    }

    Some((PlatformPath::to_path_buf(&norm), args))
}

fn split_windows_args(raw: &str) -> Option<Vec<String>> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut token_started = false;

    for ch in raw.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                token_started = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if token_started {
                    args.push(std::mem::take(&mut current));
                    token_started = false;
                }
            }
            c => {
                current.push(c);
                token_started = true;
            }
        }
    }
    if in_quotes {
        return None;
    }
    if token_started {
        args.push(current);
    }
    Some(args)
}

/// 为当前客户端的已存在应用目录查找经白名单校验的 Windows 官方卸载向导步骤。
/// 返回 `lowercase_normalized_install_dir -> WindowsUninstallerStep`。
pub fn discover_windows_uninstallers_for_spec(
    spec: &ClientInstallSpec,
    platform: &dyn PlatformAdapter,
    registry_entries: &[WindowsUninstallRegistryEntry],
) -> HashMap<String, WindowsUninstallerStep> {
    if platform.platform() != PlatformKind::Windows {
        return HashMap::new();
    }

    // 收集该客户端所有有效的安装目录及其白名单 exe 名称。
    let mut target_dirs: HashMap<String, (PathBuf, Vec<String>)> = HashMap::new();
    for app in &spec.apps {
        let exe_names = whitelisted_exe_names(app);
        for path in &app.paths {
            let norm = PlatformPath::normalize_path(path);
            let key = PlatformPath::comparison_key(&norm, true);
            if target_dirs.contains_key(&key) {
                continue;
            }
            if is_safe_windows_app_install_dir(path, platform) {
                target_dirs.insert(key, (PlatformPath::to_path_buf(&norm), exe_names.clone()));
            }
        }
    }
    if target_dirs.is_empty() {
        return HashMap::new();
    }

    let mut out: HashMap<String, WindowsUninstallerStep> = HashMap::new();
    for entry in registry_entries {
        let Some((exe_path, args)) = parse_windows_uninstall_command(&entry.uninstall_string) else {
            continue;
        };
        let exe_norm = PlatformPath::normalize_path(&exe_path);
        // 找到包含此卸载程序的白名单应用目录。
        let matched = target_dirs.iter().find(|(_, (dir, _))| {
            let dir_norm = PlatformPath::normalize_path(dir);
            PlatformPath::is_equal_or_descendant(&exe_norm, &dir_norm, true)
        });
        let Some((dir_key, (install_dir, exe_names))) = matched else {
            continue;
        };
        if out.contains_key(dir_key) {
            continue;
        }

        // 优先使用该目录中实际存在的白名单主程序 exe 做卸载完成复核；若为静态路径的别名产品（如 jianyin_agent），
        // 则回退使用卸载程序自身文件名（卸载完成后卸载程序本身也会被移除）。
        let mut verify_executables: Vec<String> = exe_names
            .iter()
            .filter(|name| directory_has_whitelisted_exe(install_dir, &[(*name).clone()], platform))
            .cloned()
            .collect();
        if verify_executables.is_empty() {
            let uninstaller_name = PlatformPath::last_path_component(&exe_norm).to_string();
            if !uninstaller_name.is_empty() {
                verify_executables.push(uninstaller_name);
            }
        }

        let step = WindowsUninstallerStep {
            executable: exe_path,
            arguments: args,
            install_dir: install_dir.clone(),
            verify_executables,
        };
        if is_valid_windows_uninstaller_step(&step, platform) {
            out.insert(dir_key.clone(), step);
        }
    }
    out
}
