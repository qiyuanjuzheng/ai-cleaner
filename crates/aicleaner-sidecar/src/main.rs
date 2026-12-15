use std::collections::BTreeMap;
use std::process::ExitCode;

fn main() -> ExitCode {
    aicleaner_rpc::stdio::run_stdio_server(BTreeMap::new())
}
