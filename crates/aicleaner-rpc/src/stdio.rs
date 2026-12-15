use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use aicleaner_core::platform::{
    DataDirectoryLock, HostPlatformAdapter, PlatformAdapter, SandboxPlatformAdapter, TemporaryRoots,
};

use crate::{ExtensionHandler, RpcServer, IDLE_TIMEOUT};

const MAX_DETACHED_WORKERS: usize = 16;
const IDLE_POLL_INTERVAL: Duration = Duration::from_secs(1);

struct WorkerTracker {
    active: Mutex<usize>,
    cvar: Condvar,
}

impl WorkerTracker {
    fn new() -> Self {
        Self {
            active: Mutex::new(0),
            cvar: Condvar::new(),
        }
    }

    fn acquire_slot(&self) {
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        while *count >= MAX_DETACHED_WORKERS {
            count = self.cvar.wait(count).unwrap_or_else(|e| e.into_inner());
        }
        *count += 1;
    }

    fn release_slot(&self) {
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        self.cvar.notify_all();
    }

    fn wait_all(&self) {
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        while *count > 0 {
            count = self.cvar.wait(count).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn wait_all_timeout(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        while *count > 0 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (guard, result) = self
                .cvar
                .wait_timeout(count, remaining)
                .unwrap_or_else(|e| e.into_inner());
            count = guard;
            if result.timed_out() {
                break;
            }
        }
    }
}

struct InFlightGuard {
    server: Arc<RpcServer>,
    tracker: Arc<WorkerTracker>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.server.end_in_flight();
        self.tracker.release_slot();
    }
}

/// Builds the host or `AI_CLEANER_HOME`-sandboxed [`PlatformAdapter`], honoring optional
/// per-instance environment overrides (used by in-process tests).
pub fn build_platform_adapter_with_env(
    env_overrides: &[(String, String)],
) -> Arc<dyn PlatformAdapter> {
    let host = HostPlatformAdapter::new();
    let env_lookup = |key: &str| -> Option<String> {
        env_overrides
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
            .or_else(|| host.environment_variable(key))
    };

    let raw_home = env_lookup("AI_CLEANER_HOME")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(home_str) = raw_home {
        let home = PathBuf::from(home_str);
        let shared_tmp = env_lookup("AI_CLEANER_SYSTEM_TMP")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let user_data = home.join(".aicleaner-data");
        let user_tmp = home.join(".aicleaner-tmp");

        let mut sandbox = SandboxPlatformAdapter::new(home);
        sandbox.custom_user_data_directory = Some(user_data);
        sandbox.custom_temporary_roots = Some(TemporaryRoots {
            shared: shared_tmp,
            user: user_tmp,
        });
        sandbox.protected_user_directories = Vec::new();
        for (k, v) in env_overrides {
            sandbox.environment_overrides.insert(k.clone(), v.clone());
        }
        Arc::new(sandbox)
    } else {
        Arc::new(host)
    }
}

/// Builds the host or `AI_CLEANER_HOME`-sandboxed [`PlatformAdapter`] from process environment.
pub fn build_platform_adapter() -> Arc<dyn PlatformAdapter> {
    build_platform_adapter_with_env(&[])
}

fn resolved_idle_timeout() -> Duration {
    std::env::var("AI_CLEANER_IDLE_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|secs| *secs > 0)
        .map(Duration::from_secs)
        .unwrap_or(IDLE_TIMEOUT)
}

enum ExitReason {
    Shutdown,
    Idle,
    Eof,
}

/// Runs the NDJSON JSON-RPC 2.0 server loop over `stdin`/`stdout`.
///
/// Used both by the standalone `aicleaner-core` CLI / Playwright E2E bridge binary and by
/// `ai-cleaner-desktop --core-stdio` for headless packaged-binary smoke verification.
pub fn run_stdio_server(extensions: BTreeMap<String, ExtensionHandler>) -> ExitCode {
    let platform = build_platform_adapter();
    let lock = match DataDirectoryLock::acquire(&platform.user_data_directory()) {
        Ok(lock) => lock,
        Err(err) => {
            eprintln!("aicleaner-core: failed to acquire data directory lock: {err}");
            return ExitCode::from(1);
        }
    };

    let idle_timeout = resolved_idle_timeout();
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let emit_stdout = Arc::clone(&stdout);
    let server = Arc::new(RpcServer::with_platform_and_extensions(
        platform,
        extensions,
        Arc::new(move |message| {
            if let Ok(encoded) = serde_json::to_string(&message) {
                let mut guard = emit_stdout.lock().unwrap_or_else(|e| e.into_inner());
                let _ = writeln!(guard, "{encoded}");
                let _ = guard.flush();
            }
        }),
    ));

    let (tx, rx) = mpsc::sync_channel::<String>(64);
    let _stdin_thread = std::thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = stdin.lock();
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim_end_matches(['\r', '\n']).to_string();
                    if tx.send(trimmed).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let tracker = Arc::new(WorkerTracker::new());
    let exit_reason = loop {
        match rx.recv_timeout(IDLE_POLL_INTERVAL) {
            Ok(line) => {
                if RpcServer::should_detach_line(&line) {
                    tracker.acquire_slot();
                    server.begin_in_flight();
                    let worker_server = Arc::clone(&server);
                    let worker_tracker = Arc::clone(&tracker);
                    std::thread::spawn(move || {
                        let _guard = InFlightGuard {
                            server: Arc::clone(&worker_server),
                            tracker: worker_tracker,
                        };
                        let _ = worker_server.handle_line(&line);
                    });
                } else if !server.handle_line(&line) {
                    break ExitReason::Shutdown;
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if server.is_idle_with_timeout(Instant::now(), idle_timeout) {
                    break ExitReason::Idle;
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                break ExitReason::Eof;
            }
        }
    };

    match exit_reason {
        ExitReason::Eof => {
            tracker.wait_all();
            server.shutdown(true);
            drop(server);
            drop(lock);
            ExitCode::SUCCESS
        }
        ExitReason::Shutdown | ExitReason::Idle => {
            server.shutdown(true);
            tracker.wait_all_timeout(Duration::from_secs(5));
            drop(server);
            drop(lock);
            // The stdin reader thread may still be blocked on `read_line`; exit cleanly
            // after releasing the data directory lock.
            std::process::exit(0);
        }
    }
}
