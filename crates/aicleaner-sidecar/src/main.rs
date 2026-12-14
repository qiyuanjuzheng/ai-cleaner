use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use aicleaner_core::platform::{
    DataDirectoryLock, HostPlatformAdapter, PlatformAdapter, SandboxPlatformAdapter, TemporaryRoots,
};
use aicleaner_rpc::RpcServer;

fn build_platform_adapter() -> Arc<dyn PlatformAdapter> {
    let host = HostPlatformAdapter::new();
    let raw_home = host
        .environment_variable("AI_CLEANER_HOME")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(home_str) = raw_home {
        let home = PathBuf::from(home_str);
        let shared_tmp = host
            .environment_variable("AI_CLEANER_SYSTEM_TMP")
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
        Arc::new(sandbox)
    } else {
        Arc::new(host)
    }
}

fn main() -> ExitCode {
    let platform = build_platform_adapter();
    let _lock = match DataDirectoryLock::acquire(&platform.user_data_directory()) {
        Ok(lock) => lock,
        Err(err) => {
            eprintln!("aicleaner-core: failed to acquire data directory lock: {err}");
            return ExitCode::from(1);
        }
    };

    let stdout = Arc::new(Mutex::new(io::stdout()));
    let emit_stdout = Arc::clone(&stdout);
    let mut server = RpcServer::with_platform(
        platform,
        Arc::new(move |message| {
            if let Ok(encoded) = serde_json::to_string(&message) {
                if let Ok(mut guard) = emit_stdout.lock() {
                    let _ = writeln!(guard, "{encoded}");
                    let _ = guard.flush();
                }
            }
        }),
    );

    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if !server.receive_line(trimmed) {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    server.shutdown(true);
    ExitCode::SUCCESS
}
