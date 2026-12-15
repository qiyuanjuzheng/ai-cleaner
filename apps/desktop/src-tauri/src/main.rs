#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::BTreeMap;

fn main() {
    if std::env::args_os().nth(1).is_some_and(|arg| arg == "--core-stdio") {
        let code = aicleaner_rpc::stdio::run_stdio_server(BTreeMap::new());
        std::process::exit(if code == std::process::ExitCode::SUCCESS {
            0
        } else {
            1
        });
    }
    ai_cleaner_desktop_lib::run();
}
