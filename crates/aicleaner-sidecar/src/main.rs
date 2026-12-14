use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};

use aicleaner_core::platform::PlatformKind;
use aicleaner_rpc::RpcServer;

fn main() {
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let emit_stdout = Arc::clone(&stdout);
    let mut server = RpcServer::new(
        PlatformKind::current(),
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
}
