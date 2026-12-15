use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use aicleaner_core::models::{CleanableItem, CleanupRecommendation, ScanCategory};
use aicleaner_core::platform::{
    FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath, SandboxPlatformAdapter,
    TemporaryRoots,
};
use aicleaner_core::rules::BuiltInClientRules;
use aicleaner_core::safety::{PlatformTrashPerformer, SafetyGuard, TrashCleaner};
use aicleaner_core::scan::{
    ClientScanSummary, ScanPerforming, ScanReport, ScanRequest, SessionActivityGuard,
};
use aicleaner_core::utilities::generate_uuid_v4;
use aicleaner_rpc::multica_guard::MulticaSessionActivityGuard;
use aicleaner_rpc::RpcServer;

struct TestEnv {
    root: PathBuf,
    home: PathBuf,
    trash_dir: PathBuf,
}

impl TestEnv {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "aicleaner-rpc-flow-{tag}-{}",
            generate_uuid_v4()
        ));
        let home = root.join("home");
        let trash_dir = root.join("mock-trash");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&trash_dir).unwrap();
        Self {
            root,
            home,
            trash_dir,
        }
    }

    fn platform(&self) -> Arc<dyn PlatformAdapter> {
        let mut sb = SandboxPlatformAdapter::new(self.home.clone());
        sb.custom_user_data_directory = Some(self.home.join(".aicleaner-data"));
        sb.custom_temporary_roots = Some(TemporaryRoots {
            shared: Some(self.home.join(".system-tmp")),
            user: self.home.join(".aicleaner-tmp"),
        });
        sb.protected_user_directories = Vec::new();
        sb.mock_trash_directory = Some(self.trash_dir.clone());
        Arc::new(sb)
    }

    fn write_file(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let p = self.home.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&p, bytes).unwrap();
        p
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct MessageQueue {
    inner: Mutex<Vec<Value>>,
    cv: Condvar,
}

impl MessageQueue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Vec::new()),
            cv: Condvar::new(),
        })
    }

    fn push(&self, msg: Value) {
        let mut q = self.inner.lock().unwrap();
        q.push(msg);
        self.cv.notify_all();
    }

    fn take_by_id(&self, id: i64) -> Value {
        let mut q = self.inner.lock().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(pos) = q.iter().position(|m| m.get("id").and_then(Value::as_i64) == Some(id))
            {
                return q.remove(pos);
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(!remaining.is_zero(), "timed out waiting for response id={id}");
            let (guard, _) = self.cv.wait_timeout(q, remaining).unwrap();
            q = guard;
        }
    }

    fn take_notification(&self, method: &str) -> Value {
        let mut q = self.inner.lock().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(pos) = q
                .iter()
                .position(|m| m.get("method").and_then(Value::as_str) == Some(method))
            {
                return q.remove(pos);
            }
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for notification method={method}"
            );
            let (guard, _) = self.cv.wait_timeout(q, remaining).unwrap();
            q = guard;
        }
    }
}

fn rpc_call(server: &mut RpcServer, q: &MessageQueue, id: i64, method: &str, params: Value) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    assert!(server.receive_payload(req));
    q.take_by_id(id)
}

fn handshake(server: &mut RpcServer, q: &MessageQueue) {
    let rep = rpc_call(
        server,
        q,
        1,
        "core.handshake",
        json!({ "protocolVersion": "1.0", "clientVersion": "2.0.0" }),
    );
    assert_eq!(rep["result"]["protocolVersion"], "1.0");
}

#[test]
fn full_scan_query_selection_preview_trash_and_history_flow() {
    let env = TestEnv::new("scan-clean");
    let platform = env.platform();

    // Seed Claude Code debug log + project session, plus Codex session under the same project.
    let proj_path = if platform.platform() == PlatformKind::Windows {
        "C:/Users/demo/workspace/alpha".to_string()
    } else {
        "/Users/demo/workspace/alpha".to_string()
    };

    let claude_session = env.write_file(
        ".claude/projects/-alpha/11111111-1111-4111-8111-111111111111.jsonl",
        format!(
            "{}\n",
            json!({
                "cwd": proj_path,
                "type": "user",
                "message": { "role": "user", "content": "Build Rust RPC server" }
            })
        )
        .as_bytes(),
    );
    let _codex_log = env.write_file(".codex/log/agent.log", &[b'a'; 2048]);
    let _codex_session = env.write_file(
        ".codex/sessions/2026/01/10/rollout-2026-01-10T10-00-00-bbb.jsonl",
        format!(
            "{}\n{}\n",
            json!({ "type": "session_meta", "payload": { "cwd": proj_path, "id": "bbb" } }),
            json!({ "type": "event_msg", "payload": { "type": "user_message", "message": "Audit safety guard" } })
        )
        .as_bytes(),
    );

    let q = MessageQueue::new();
    let q_emit = Arc::clone(&q);
    let mut server = RpcServer::with_platform(
        Arc::clone(&platform),
        Arc::new(move |msg| q_emit.push(msg)),
    );
    handshake(&mut server, &q);

    // 1. Start scan and wait for completion
    let start = rpc_call(&mut server, &q, 10, "scan.start", json!({}));
    let scan_id = start["result"]["scanId"].as_str().unwrap().to_string();
    let completed = q.take_notification("scan.completed");
    assert_eq!(completed["params"]["scanId"], scan_id);
    assert_eq!(completed["params"]["status"], "completed");
    assert!(completed["params"]["reportRevision"].as_u64().unwrap() >= 1);

    // 2. Summary & clients.list
    let summary = rpc_call(&mut server, &q, 11, "report.summary", json!({ "scanId": scan_id }));
    assert!(summary["result"]["totalItemCount"].as_u64().unwrap() >= 3);

    let clients = rpc_call(&mut server, &q, 12, "clients.list", json!({ "scanId": scan_id }));
    let client_ids: HashSet<String> = clients["result"]["clients"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap().to_string())
        .collect();
    assert!(client_ids.contains("claude-code"));
    assert!(client_ids.contains("codex"));

    // 3. items.query with groupBy=project and items.get / items.resolvePath
    let queried = rpc_call(
        &mut server,
        &q,
        13,
        "items.query",
        json!({
            "scanId": scan_id,
            "scope": { "kind": "all" },
            "groupBy": "project",
            "sort": "sizeDesc",
            "offset": 0,
            "limit": 50
        }),
    );
    assert!(queried["result"]["projectGroups"].as_array().is_some());
    let items = queried["result"]["items"].as_array().unwrap();
    let log_item = items
        .iter()
        .find(|i| i["fileName"] == "agent.log")
        .expect("agent.log should be discovered");
    let log_id = log_item["id"].as_str().unwrap().to_string();

    let fetched = rpc_call(
        &mut server,
        &q,
        14,
        "items.get",
        json!({ "scanId": scan_id, "ids": [log_id] }),
    );
    assert_eq!(fetched["result"]["items"][0]["fileName"], "agent.log");

    let resolved = rpc_call(
        &mut server,
        &q,
        15,
        "items.resolvePath",
        json!({ "scanId": scan_id, "itemId": log_id }),
    );
    assert!(resolved["result"]["path"]
        .as_str()
        .unwrap()
        .ends_with("agent.log"));

    // 4. Projects & project spaces
    let projects = rpc_call(&mut server, &q, 16, "projects.list", json!({ "scanId": scan_id }));
    let alpha_proj = projects["result"]["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["name"] == "alpha")
        .expect("alpha project should be grouped");
    let alpha_id = alpha_proj["projectId"].as_str().unwrap().to_string();

    let proj_sessions = rpc_call(
        &mut server,
        &q,
        17,
        "projects.sessions",
        json!({ "scanId": scan_id, "projectId": alpha_id }),
    );
    assert_eq!(proj_sessions["result"]["total"], 2);

    let spaces = rpc_call(
        &mut server,
        &q,
        18,
        "projectSpace.list",
        json!({ "scanId": scan_id }),
    );
    assert!(!spaces["result"]["projects"].as_array().unwrap().is_empty());

    // Protect project space -> sessions become protected, then unprotect
    let space_id = spaces["result"]["projects"][0]["projectId"]
        .as_str()
        .unwrap()
        .to_string();
    let prot_on = rpc_call(
        &mut server,
        &q,
        19,
        "projectSpace.setProtection",
        json!({ "scanId": scan_id, "projectId": space_id, "enabled": true }),
    );
    assert!(prot_on["result"]["reportRevision"].as_u64().unwrap() >= 2);
    let prot_off = rpc_call(
        &mut server,
        &q,
        20,
        "projectSpace.setProtection",
        json!({ "scanId": scan_id, "projectId": space_id, "enabled": false }),
    );
    assert!(prot_off["result"]["reportRevision"].as_u64().unwrap() >= 3);

    // 5. Exclude claude session & restore it
    let claude_item_id = items
        .iter()
        .find(|i| i["fileName"] == "11111111-1111-4111-8111-111111111111.jsonl")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let excluded = rpc_call(
        &mut server,
        &q,
        21,
        "excluded.add",
        json!({ "scanId": scan_id, "itemId": claude_item_id }),
    );
    let excl_record_id = excluded["result"]["record"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(claude_session.exists());

    let excl_list = rpc_call(&mut server, &q, 22, "excluded.list", json!({}));
    assert_eq!(excl_list["result"]["records"].as_array().unwrap().len(), 1);
    assert_eq!(excl_list["result"]["statuses"][&excl_record_id], true);

    let _ = rpc_call(
        &mut server,
        &q,
        23,
        "excluded.restore",
        json!({ "id": excl_record_id }),
    );
    let excl_after = rpc_call(&mut server, &q, 24, "excluded.list", json!({}));
    assert!(excl_after["result"]["records"].as_array().unwrap().is_empty());

    // 6. Select recommended log, preview, stale token check, then execute trash
    let sel = rpc_call(
        &mut server,
        &q,
        25,
        "selection.apply",
        json!({ "scanId": scan_id, "op": "selectRecommendedInScope" }),
    );
    assert!(sel["result"]["selectedCount"].as_u64().unwrap() >= 1);

    let preview = rpc_call(
        &mut server,
        &q,
        26,
        "trash.preview",
        json!({ "scanId": scan_id }),
    );
    let token = preview["result"]["confirmationToken"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(preview["result"]["totalBytes"].as_i64().unwrap() >= 2048);

    // Wrong token must fail with CONFIRMATION_TOKEN_INVALID (-32006)
    let bad_exec = rpc_call(
        &mut server,
        &q,
        27,
        "trash.execute",
        json!({ "scanId": scan_id, "confirmationToken": "00000000-0000-4000-8000-000000000000" }),
    );
    assert_eq!(bad_exec["error"]["code"], -32006);
    assert_eq!(bad_exec["error"]["data"]["name"], "CONFIRMATION_TOKEN_INVALID");

    // Valid token executes trash into mock trash dir and records cleanup history
    let exec = rpc_call(
        &mut server,
        &q,
        28,
        "trash.execute",
        json!({ "scanId": scan_id, "confirmationToken": token }),
    );
    assert_eq!(exec["result"]["result"]["trashedCount"], 1);
    assert!(exec["result"]["result"]["freedBytes"].as_i64().unwrap() >= 2048);
    let hist_id = exec["result"]["historyRecord"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // 7. History list, delete, clear
    let hist_list = rpc_call(&mut server, &q, 29, "history.list", json!({}));
    assert_eq!(hist_list["result"]["records"].as_array().unwrap().len(), 1);
    let _ = rpc_call(&mut server, &q, 30, "history.delete", json!({ "id": hist_id }));
    let hist_empty = rpc_call(&mut server, &q, 31, "history.list", json!({}));
    assert!(hist_empty["result"]["records"].as_array().unwrap().is_empty());
}

#[test]
fn settings_plugins_repo_roots_and_disk_capacity_flows() {
    let env = TestEnv::new("stores-plugins");
    let platform = env.platform();
    let repo_dir = env.home.join("repos/my-service");
    fs::create_dir_all(&repo_dir).unwrap();

    let q = MessageQueue::new();
    let q_emit = Arc::clone(&q);
    let mut server = RpcServer::with_platform(
        Arc::clone(&platform),
        Arc::new(move |msg| q_emit.push(msg)),
    );
    handshake(&mut server, &q);

    // Settings partial patch & validation
    let bad_set = rpc_call(&mut server, &q, 10, "settings.set", json!({}));
    assert_eq!(bad_set["error"]["code"], -32602);
    let bad_year = rpc_call(
        &mut server,
        &q,
        11,
        "settings.set",
        json!({ "seasonalPromptYear": 1999 }),
    );
    assert_eq!(bad_year["error"]["code"], -32602);

    let updated = rpc_call(
        &mut server,
        &q,
        12,
        "settings.set",
        json!({
            "appearanceMode": "dark",
            "themeId": "kiroween",
            "seasonalPromptYear": 2026,
            "language": "ja"
        }),
    );
    assert_eq!(updated["result"]["appearanceMode"], "dark");
    assert_eq!(updated["result"]["themeId"], "kiroween");
    assert_eq!(updated["result"]["seasonalPromptYear"], 2026);
    assert_eq!(updated["result"]["language"], "ja");

    // Plugins list, disable built-in client, verify persisted, re-enable
    let plugins = rpc_call(&mut server, &q, 13, "plugins.list", json!({}));
    assert!(plugins["result"]["builtInClients"].as_array().unwrap().len() >= 10);

    let disabled = rpc_call(
        &mut server,
        &q,
        14,
        "plugins.setEnabled",
        json!({ "id": "cursor", "enabled": false }),
    );
    assert_eq!(disabled["result"]["builtInClient"]["id"], "cursor");
    assert_eq!(disabled["result"]["builtInClient"]["enabled"], false);

    let settings_after = rpc_call(&mut server, &q, 15, "settings.get", json!({}));
    assert_eq!(
        settings_after["result"]["disabledBuiltInClientIds"],
        json!(["cursor"])
    );

    let reenabled = rpc_call(
        &mut server,
        &q,
        16,
        "plugins.setEnabled",
        json!({ "id": "cursor", "enabled": true }),
    );
    assert_eq!(reenabled["result"]["builtInClient"]["enabled"], true);

    // Repo roots validate, add, list, remove, plus home-root safety block
    let home_str = PlatformPath::file_system_path(&env.home);
    let val_home = rpc_call(
        &mut server,
        &q,
        17,
        "repoRoots.validate",
        json!({ "path": home_str }),
    );
    assert_eq!(val_home["result"]["allowed"], false);

    let add_home = rpc_call(
        &mut server,
        &q,
        18,
        "repoRoots.add",
        json!({ "path": home_str }),
    );
    assert_eq!(add_home["error"]["code"], -32010);
    assert_eq!(add_home["error"]["data"]["name"], "SAFETY_BLOCKED");

    let repo_str = PlatformPath::file_system_path(&repo_dir);
    let val_ok = rpc_call(
        &mut server,
        &q,
        19,
        "repoRoots.validate",
        json!({ "path": repo_str }),
    );
    assert_eq!(val_ok["result"]["allowed"], true);

    let added = rpc_call(
        &mut server,
        &q,
        20,
        "repoRoots.add",
        json!({ "path": repo_str, "displayName": "My Service" }),
    );
    let root_id = added["result"]["root"]["id"].as_str().unwrap().to_string();
    assert_eq!(added["result"]["root"]["displayName"], "My Service");

    let roots = rpc_call(&mut server, &q, 21, "repoRoots.list", json!({}));
    assert_eq!(roots["result"]["roots"].as_array().unwrap().len(), 1);
    assert_eq!(roots["result"]["statuses"][&root_id], true);

    let removed = rpc_call(
        &mut server,
        &q,
        22,
        "repoRoots.remove",
        json!({ "id": root_id }),
    );
    assert!(removed["result"]["roots"].as_array().unwrap().is_empty());

    // Disk capacity returns valid total & available bytes
    let cap = rpc_call(&mut server, &q, 23, "disk.capacity", json!({}));
    assert!(cap["result"]["total"].as_i64().unwrap() > 0);
}

#[test]
fn risk_confirmation_and_scan_cancel_and_multica_guard_semantics() {
    let env = TestEnv::new("risk-cancel");
    let platform = env.platform();

    // 1. Test MulticaSessionActivityGuard directly on registry + completion marker + recency
    let ws_root = env.home.join("multica_workspaces");
    let task_active = ws_root.join("proj-a/task-1");
    let task_done = ws_root.join("proj-a/task-2");
    fs::create_dir_all(&task_active).unwrap();
    fs::create_dir_all(&task_done).unwrap();
    fs::write(task_active.join(".task_lock"), b"1").unwrap();
    fs::write(task_done.join(".managed_env.json"), b"{}").unwrap();
    fs::write(task_done.join(".gc_meta.json"), b"{}").unwrap();
    let reg_dir1 = ws_root.join(".task_roots/h1");
    let reg_dir2 = ws_root.join(".task_roots/h2");
    fs::create_dir_all(&reg_dir1).unwrap();
    fs::create_dir_all(&reg_dir2).unwrap();
    fs::write(
        reg_dir1.join("root.json"),
        br#"{"relative_path":"proj-a/task-1"}"#,
    )
    .unwrap();
    fs::write(
        reg_dir2.join("root.json"),
        br#"{"relative_path":"proj-a/task-2"}"#,
    )
    .unwrap();

    let guard = MulticaSessionActivityGuard::new(Arc::clone(&platform));
    let now = FileTimestamp::from_secs(1_800_000_000);
    let old = FileTimestamp::from_secs(1_800_000_000 - 48 * 3600);
    let verdict_active = guard.evaluate_activity(&task_active, Some(old), now);
    assert!(verdict_active.is_active());
    assert!(verdict_active
        .reasons
        .iter()
        .any(|r| r.key == "ownershipRegistryActive"));

    let verdict_done = guard.evaluate_activity(&task_done, Some(old), now);
    assert!(!verdict_done.is_active());

    // 2. Custom slow/cancellable scanner + NotRecommended risk confirmation flow
    let risk_file = env.write_file(".claude/custom-risk.dat", b"risky-data");
    let safety_guard = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());

    struct StubScanner {
        home: PathBuf,
        safety: SafetyGuard,
        risk_path: PathBuf,
        delay: Duration,
    }

    impl ScanPerforming for StubScanner {
        fn home_directory(&self) -> &Path {
            &self.home
        }
        fn safety_guard(&self) -> &SafetyGuard {
            &self.safety
        }
        fn scan_with_request(&self, request: ScanRequest<'_>) -> ScanReport {
            let steps = 20;
            for _ in 0..steps {
                if (request.is_cancelled)() {
                    return ScanReport::new(FileTimestamp::now(), Vec::new(), 1, 0, 0, None);
                }
                std::thread::sleep(self.delay / steps);
            }
            let item = CleanableItem::new(
                "claude-code",
                "Claude Code",
                "risk-rule",
                "Risk File",
                "custom-risk.dat",
                self.risk_path.clone(),
                ScanCategory::Sessions,
                Some(CleanupRecommendation::NotRecommended),
                "Active risk item",
                10,
                1,
                FileTimestamp::now(),
                false,
            );
            let profile = BuiltInClientRules::profiles_for(self.safety.platform(), Some(&self.safety))
                .into_iter()
                .find(|p| p.id == "claude-code")
                .expect("claude-code profile");
            let summary = ClientScanSummary::new(profile, vec![item], Vec::new(), 0);
            ScanReport::new(FileTimestamp::now(), vec![summary], 1, 1, 0, None)
        }
    }

    let q = MessageQueue::new();
    let q_emit = Arc::clone(&q);
    let cleaner = Arc::new(TrashCleaner::new(
        safety_guard.clone(),
        Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
    ));
    let mut server = RpcServer::with_components(
        Arc::clone(&platform),
        Some(Arc::new(StubScanner {
            home: env.home.clone(),
            safety: safety_guard.clone(),
            risk_path: risk_file.clone(),
            delay: Duration::from_millis(300),
        })),
        Some(cleaner),
        BTreeMap::new(),
        Arc::new(move |msg| q_emit.push(msg)),
    );
    handshake(&mut server, &q);

    // Start & immediately cancel scan
    let start1 = rpc_call(&mut server, &q, 10, "scan.start", json!({}));
    let scan_id1 = start1["result"]["scanId"].as_str().unwrap().to_string();
    let _ = rpc_call(
        &mut server,
        &q,
        11,
        "scan.cancel",
        json!({ "scanId": scan_id1 }),
    );
    let done1 = q.take_notification("scan.completed");
    assert_eq!(done1["params"]["status"], "cancelled");

    // Run full scan and test RISK_CONFIRMATION_REQUIRED -> selection.confirmRisk -> trash.execute
    let start2 = rpc_call(&mut server, &q, 20, "scan.start", json!({}));
    let scan_id2 = start2["result"]["scanId"].as_str().unwrap().to_string();
    let done2 = q.take_notification("scan.completed");
    assert_eq!(done2["params"]["status"], "completed");

    let queried = rpc_call(
        &mut server,
        &q,
        21,
        "items.query",
        json!({ "scanId": scan_id2 }),
    );
    let risk_id = queried["result"]["items"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Toggling NotRecommended item without confirmation must return -32005
    let toggle_err = rpc_call(
        &mut server,
        &q,
        22,
        "selection.apply",
        json!({ "scanId": scan_id2, "op": "toggle", "itemIds": [risk_id] }),
    );
    assert_eq!(toggle_err["error"]["code"], -32005);
    assert_eq!(
        toggle_err["error"]["data"]["name"],
        "RISK_CONFIRMATION_REQUIRED"
    );

    // Explicit risk confirmation selects it
    let confirmed = rpc_call(
        &mut server,
        &q,
        23,
        "selection.confirmRisk",
        json!({ "scanId": scan_id2, "itemId": risk_id }),
    );
    assert_eq!(confirmed["result"]["selectedCount"], 1);
    assert_eq!(confirmed["result"]["hasNotRecommended"], true);

    let preview = rpc_call(
        &mut server,
        &q,
        24,
        "trash.preview",
        json!({ "scanId": scan_id2 }),
    );
    let token = preview["result"]["confirmationToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Executing without acknowledgedNotRecommendedRisk must fail with -32005
    let unack = rpc_call(
        &mut server,
        &q,
        25,
        "trash.execute",
        json!({ "scanId": scan_id2, "confirmationToken": token }),
    );
    assert_eq!(unack["error"]["code"], -32005);
}

#[test]
fn uninstall_preview_risk_gate_and_execute_rpc_flow() {
    let env = TestEnv::new("uninstall-rpc");
    let platform = env.platform();
    // `continue` is file-only (`~/.continue`) across all 3 platforms (no packages or GUI app),
    // keeping this test 100% isolated from host package managers and running apps.
    let cfg_file = env.write_file(".continue/config.json", b"{\"apiKey\":\"secret\"}");
    let cache_file = env.write_file(".continue/index/cache.bin", &[b'z'; 1024]);
    assert!(cfg_file.exists());
    assert!(cache_file.exists());

    let q = MessageQueue::new();
    let q_emit = Arc::clone(&q);
    let mut server = RpcServer::with_platform(
        Arc::clone(&platform),
        Arc::new(move |msg| q_emit.push(msg)),
    );
    handshake(&mut server, &q);

    // Unknown client fails with Invalid params (-32602)
    let bad = rpc_call(
        &mut server,
        &q,
        10,
        "uninstall.preview",
        json!({ "clientId": "nonexistent-client" }),
    );
    assert_eq!(bad["error"]["code"], -32602);

    // Preview `continue` with credentials=true -> issues confirmationToken
    let prev = rpc_call(
        &mut server,
        &q,
        11,
        "uninstall.preview",
        json!({ "clientId": "continue", "includeCredentials": true }),
    );
    assert_eq!(prev["result"]["plan"]["clientId"], "continue");
    assert_eq!(prev["result"]["plan"]["includeCredentials"], true);
    assert_eq!(prev["result"]["plan"]["isExecutable"], true);
    let token = prev["result"]["confirmationToken"]
        .as_str()
        .expect("executable plan should issue token")
        .to_string();

    // Executing credentials uninstall without acknowledgedDataLoss fails with -32005
    let unack = rpc_call(
        &mut server,
        &q,
        12,
        "uninstall.execute",
        json!({ "confirmationToken": token }),
    );
    assert_eq!(unack["error"]["code"], -32005);
    assert_eq!(unack["error"]["data"]["name"], "RISK_CONFIRMATION_REQUIRED");

    // Wrong token fails with CONFIRMATION_TOKEN_INVALID (-32006)
    let bad_tok = rpc_call(
        &mut server,
        &q,
        13,
        "uninstall.execute",
        json!({
            "confirmationToken": "00000000-0000-4000-8000-000000000000",
            "acknowledgedDataLoss": true
        }),
    );
    assert_eq!(bad_tok["error"]["code"], -32006);

    // Valid token + acknowledgedDataLoss executes into mock trash and records uninstall history!
    let exec = rpc_call(
        &mut server,
        &q,
        14,
        "uninstall.execute",
        json!({ "confirmationToken": token, "acknowledgedDataLoss": true }),
    );
    assert_eq!(exec["result"]["result"]["clientId"], "continue");
    assert!(!exec["result"]["result"]["trashed"].as_array().unwrap().is_empty());
    assert_eq!(exec["result"]["historyRecord"]["kind"], "uninstall");
    assert!(!cfg_file.exists());
    assert!(!cache_file.exists());
}

#[test]
fn dev_cache_scan_preview_execute_and_resolve_path_rpc_flow() {
    let env = TestEnv::new("devcache-rpc");
    let bun_cache = env.home.join("custom-bun-cache");
    fs::create_dir_all(bun_cache.join("zod@3.23.0@@@1")).unwrap();
    fs::write(bun_cache.join("zod@3.23.0@@@1/package.json"), &[b'z'; 1536]).unwrap();

    let mut sandbox_env = HashMap::new();
    sandbox_env.insert(
        "BUN_INSTALL_CACHE_DIR".to_string(),
        PlatformPath::file_system_path(&bun_cache),
    );
    let mut sb = SandboxPlatformAdapter::new(env.home.clone()).with_platform(PlatformKind::current());
    sb.environment_overrides = sandbox_env;
    sb.mock_trash_directory = Some(env.trash_dir.clone());
    sb.custom_user_data_directory = Some(env.home.join(".aicleaner-data"));
    let platform: Arc<dyn PlatformAdapter> = Arc::new(sb);

    let q = MessageQueue::new();
    let q_emit = Arc::clone(&q);
    let mut server = RpcServer::with_platform(
        Arc::clone(&platform),
        Arc::new(move |msg| q_emit.push(msg)),
    );
    handshake(&mut server, &q);

    // 1. Scan dev caches
    let scan1 = rpc_call(&mut server, &q, 10, "devCache.scan", json!({}));
    let snap1_id = scan1["result"]["snapshotID"]
        .as_str()
        .expect("snapshotID")
        .to_string();
    let bun_item = scan1["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == "devcache:bun:cache")
        .expect("devcache:bun:cache item");
    assert_eq!(bun_item["status"], "ready");
    assert_eq!(bun_item["sizeBytes"], 1536);

    // Cached scan returns identical snapshotID when forceRefresh is false/omitted
    let scan_cached = rpc_call(&mut server, &q, 11, "devCache.scan", json!({}));
    assert_eq!(scan_cached["result"]["snapshotID"], snap1_id);

    // forceRefresh produces a fresh snapshotID
    let scan2 = rpc_call(
        &mut server,
        &q,
        12,
        "devCache.scan",
        json!({ "forceRefresh": true }),
    );
    let snap2_id = scan2["result"]["snapshotID"].as_str().unwrap().to_string();
    assert_ne!(snap1_id, snap2_id);

    // 2. resolvePath returns real filesystem path for current snapshot
    let resolved = rpc_call(
        &mut server,
        &q,
        13,
        "devCache.resolvePath",
        json!({ "snapshotID": snap2_id, "itemID": "devcache:bun:cache" }),
    );
    assert_eq!(
        resolved["result"]["path"],
        PlatformPath::file_system_path(&bun_cache)
    );

    // 3. execute without prior preview fails with CONFIRMATION_TOKEN_INVALID (-32006)
    let unpreviewed = rpc_call(
        &mut server,
        &q,
        14,
        "devCache.execute",
        json!({ "snapshotID": snap2_id, "itemIDs": ["devcache:bun:cache"] }),
    );
    assert_eq!(unpreviewed["error"]["code"], -32006);
    assert_eq!(
        unpreviewed["error"]["data"]["name"],
        "CONFIRMATION_TOKEN_INVALID"
    );

    // 4. preview -> execute moves bun cache to mock trash & records devCache history
    let preview = rpc_call(
        &mut server,
        &q,
        15,
        "devCache.preview",
        json!({ "snapshotID": snap2_id, "itemIDs": ["devcache:bun:cache"] }),
    );
    assert_eq!(
        preview["result"]["executableItems"].as_array().unwrap().len(),
        1
    );
    assert_eq!(preview["result"]["trashBytes"], 1536);

    let exec = rpc_call(
        &mut server,
        &q,
        16,
        "devCache.execute",
        json!({ "snapshotID": snap2_id, "itemIDs": ["devcache:bun:cache"] }),
    );
    assert_eq!(exec["result"]["totalFreedBytes"], 1536);
    assert_eq!(exec["result"]["succeededCount"], 1);
    assert!(!bun_cache.exists());

    // 5. Re-executing same snapshot fails with -32602 (snapshot was refreshed)
    let replay = rpc_call(
        &mut server,
        &q,
        17,
        "devCache.execute",
        json!({ "snapshotID": snap2_id, "itemIDs": ["devcache:bun:cache"] }),
    );
    assert_eq!(replay["error"]["code"], -32602);

    // 6. History includes devCache record
    let history = rpc_call(&mut server, &q, 18, "history.list", json!({}));
    let records = history["result"]["records"].as_array().unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["kind"], "devCache");
    assert_eq!(records[0]["freedBytes"], 1536);
}

#[test]
fn inventory_list_resolve_preview_and_execute_rpc_flow() {
    let env = TestEnv::new("inventory-rpc");
    let platform = env.platform();

    // Create duplicate skill across `.agents/skills/demo` (kept) and `.claude/skills/demo` (removable)
    let skill_md = "---\nname: demo-skill\ndescription: Demo\n---\nBody content\n";
    let agents_skill = env.write_file(".agents/skills/demo/SKILL.md", skill_md.as_bytes());
    let claude_skill = env.write_file(".claude/skills/demo/SKILL.md", skill_md.as_bytes());
    // Also add an MCP server config in `.claude.json`
    env.write_file(
        ".claude.json",
        br#"{"mcpServers":{"remote-srv":{"url":"https://user:pass@mcp.example.com/sse?key=secret"}}}"#,
    );

    let q = MessageQueue::new();
    let q_emit = Arc::clone(&q);
    let mut server = RpcServer::with_platform(
        Arc::clone(&platform),
        Arc::new(move |msg| q_emit.push(msg)),
    );
    handshake(&mut server, &q);

    // 1. inventory.list rejects non-empty params
    let bad_list = rpc_call(&mut server, &q, 10, "inventory.list", json!({ "extra": 1 }));
    assert_eq!(bad_list["error"]["code"], -32602);

    // 2. inventory.list returns skills, dedupe groups, and redacted MCP server
    let list = rpc_call(&mut server, &q, 11, "inventory.list", json!({}));
    assert_eq!(list["result"]["revision"], 1);
    let mcp_servers = list["result"]["mcpServers"].as_array().unwrap();
    let remote = mcp_servers
        .iter()
        .find(|s| s["name"] == "remote-srv")
        .expect("remote-srv MCP entry");
    assert_eq!(
        remote["url"],
        "https://<redacted>@mcp.example.com/sse?key=<redacted>"
    );
    assert_eq!(remote["statusReason"], "remoteTransport");

    let groups = list["result"]["groups"].as_array().unwrap();
    let demo_group = groups
        .iter()
        .find(|g| g["name"] == "demo-skill")
        .expect("demo-skill group");
    assert_eq!(demo_group["kind"], "duplicateCopies");
    let removable_id = demo_group["removableEntityIds"][0]
        .as_str()
        .expect("removable entity id")
        .to_string();

    // 3. inventory.resolvePath resolves entryId -> real filesystem path
    let resolved = rpc_call(
        &mut server,
        &q,
        12,
        "inventory.resolvePath",
        json!({ "entryId": removable_id }),
    );
    let resolved_path = resolved["result"]["path"].as_str().unwrap();
    assert_eq!(
        PlatformPath::normalize(resolved_path),
        PlatformPath::normalize_path(claude_skill.parent().unwrap())
    );
    #[cfg(windows)]
    assert!(!resolved_path.contains('/'));

    // 4. inventory.preview issues single-use token & plan
    let preview = rpc_call(
        &mut server,
        &q,
        13,
        "inventory.preview",
        json!({ "entryIds": [removable_id] }),
    );
    let token = preview["result"]["token"].as_str().unwrap().to_string();
    assert_eq!(preview["result"]["revision"], 1);
    assert_eq!(preview["result"]["totalBytes"], skill_md.len() as i64);

    // 5. Wrong token fails with CONFIRMATION_TOKEN_INVALID (-32006)
    let bad_exec = rpc_call(
        &mut server,
        &q,
        14,
        "inventory.execute",
        json!({ "token": "wrong-token" }),
    );
    assert_eq!(bad_exec["error"]["code"], -32006);

    // 6. Valid token trashes duplicate copy, keeps agents copy, and records history!
    let exec = rpc_call(
        &mut server,
        &q,
        15,
        "inventory.execute",
        json!({ "token": token }),
    );
    assert_eq!(exec["result"]["result"]["trashedCount"], 1);
    assert_eq!(exec["result"]["result"]["freedBytes"], skill_md.len() as i64);
    assert!(exec["result"]["historyRecord"].is_object());
    assert!(!claude_skill.exists());
    assert!(agents_skill.exists());

    // 7. Reusing the same token fails with -32006 (single-use)
    let replay = rpc_call(
        &mut server,
        &q,
        16,
        "inventory.execute",
        json!({ "token": token }),
    );
    assert_eq!(replay["error"]["code"], -32006);
}

#[test]
fn audit_hardening_wire_enums_ancestor_exclusion_unknown_fields_and_idle_watchdog() {
    use std::time::Instant;

    let env = TestEnv::new("audit-hardening");
    let home = env.home.clone();
    // Create a cleanable directory item (`.claude/file-history/<session-dir>`) containing a nested file.
    let nested_file = env.write_file(".claude/file-history/session-dir/keep-me.log", &[b'k'; 256]);
    let _sibling_file = env.write_file(".claude/file-history/session-dir/drop-me.log", &[b'd'; 512]);
    let _debug_log = env.write_file(".claude/debug/agent.log", &[b'a'; 128]);

    let platform = env.platform();
    let q = MessageQueue::new();
    let q_emit = Arc::clone(&q);
    let mut server = RpcServer::with_platform(
        platform,
        Arc::new(move |msg| q_emit.push(msg)),
    );
    assert!(server.is_idle_with_timeout(
        Instant::now() + Duration::from_secs(601),
        Duration::from_secs(600),
    ));
    assert!(RpcServer::should_detach_line(
        r#"{"jsonrpc":"2.0","id":1,"method":"inventory.list","params":{}}"#
    ));
    assert!(!RpcServer::should_detach_line(
        r#"{"jsonrpc":"2.0","id":1,"method":"core.ping","params":{}}"#
    ));

    let hs = rpc_call(
        &mut server,
        &q,
        1,
        "core.handshake",
        json!({ "protocolVersion": "1.0" }),
    );
    assert_eq!(hs["result"]["protocolVersion"], "1.0");

    // Start scan and wait for completion
    let start = rpc_call(&mut server, &q, 2, "scan.start", json!({}));
    let scan_id = start["result"]["scanId"].as_str().unwrap().to_string();
    let completed = q.take_notification("scan.completed");
    assert_eq!(completed["params"]["status"], "completed");

    // Not idle while a session is cached
    assert!(!server.is_idle_with_timeout(
        Instant::now() + Duration::from_secs(601),
        Duration::from_secs(600),
    ));

    // #1: All 5 schema-defined ScanItemSort wire values & olderThan90Days age filter succeed
    for (idx, sort_val) in ["sizeDesc", "sizeAsc", "modifiedDesc", "modifiedAsc", "nameAsc"]
        .iter()
        .enumerate()
    {
        let rep = rpc_call(
            &mut server,
            &q,
            10 + idx as i64,
            "items.query",
            json!({
                "scanId": scan_id,
                "sort": sort_val,
                "filter": { "age": "olderThan90Days" },
                "offset": 0,
                "limit": 50
            }),
        );
        assert!(
            rep["result"].is_object(),
            "sort={sort_val} with olderThan90Days must succeed, got {rep}"
        );
    }

    // Legacy wrong sort wire string must be rejected with -32602
    let bad_sort = rpc_call(
        &mut server,
        &q,
        20,
        "items.query",
        json!({ "scanId": scan_id, "sort": "sizeDescending" }),
    );
    assert_eq!(bad_sort["error"]["code"], -32602);

    // #29: Unknown fields must be rejected with -32602 on hardened endpoints
    for (req_id, method, params) in [
        (
            30,
            "trash.execute",
            json!({ "scanId": scan_id, "confirmationToken": "tok", "extra": true }),
        ),
        (
            31,
            "uninstall.preview",
            json!({ "clientId": "cursor", "extra": true }),
        ),
        (
            32,
            "uninstall.execute",
            json!({ "confirmationToken": "tok", "extra": true }),
        ),
        (
            33,
            "excluded.addProject",
            json!({ "scanId": scan_id, "projectId": "p", "clientId": "claude-code", "extra": true }),
        ),
        (
            34,
            "settings.set",
            json!({ "language": "en", "extra": true }),
        ),
    ] {
        let rep = rpc_call(&mut server, &q, req_id, method, params);
        assert_eq!(
            rep["error"]["code"], -32602,
            "{method} must reject unknown fields, got {rep}"
        );
    }

    // #2: Exclude a child file inside a scanned directory item via store, then trash the directory:
    // TrashCleaner's check_excluded must call `blocks_cleanup(path, is_dir)` and block the ancestor dir!
    let all_items_rep = rpc_call(
        &mut server,
        &q,
        40,
        "items.query",
        json!({ "scanId": scan_id, "sort": "sizeDesc", "offset": 0, "limit": 50 }),
    );
    let items = all_items_rep["result"]["items"].as_array().unwrap();
    let dir_item = items
        .iter()
        .find(|i| i["isDirectory"] == true && i["fileName"] == "session-dir")
        .expect("expected session-dir directory item from .claude/file-history");
    let dir_id = dir_item["id"].as_str().unwrap().to_string();

    let sel = rpc_call(
        &mut server,
        &q,
        42,
        "selection.apply",
        json!({ "scanId": scan_id, "op": "toggle", "itemIds": [dir_id] }),
    );
    assert_eq!(sel["result"]["selectedCount"], 1);
    let preview = rpc_call(
        &mut server,
        &q,
        43,
        "trash.preview",
        json!({ "scanId": scan_id }),
    );
    let token = preview["result"]["confirmationToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Persist an exclusion for the child file inside the directory directly in the store
    let store = aicleaner_core::storage::ExcludedItemStore::new(
        home.join(".aicleaner-data/excluded-items.json"),
        None,
    );
    let nested_norm = PlatformPath::normalize_path(&nested_file);
    store
        .add(aicleaner_core::storage::ExcludedItemRecord::new(
            &nested_norm,
            "keep-me.log",
            "claude-code",
            "Claude Code",
            ScanCategory::Logs,
            false,
            FileTimestamp::now(),
            None,
            None,
        ))
        .unwrap();

    let exec = rpc_call(
        &mut server,
        &q,
        44,
        "trash.execute",
        json!({
            "scanId": scan_id,
            "confirmationToken": token,
            "acknowledgedNotRecommendedRisk": true
        }),
    );
    // Either rejected as stale confirmation (-32006) OR blocked inside TrashCleaner as skippedProtected!
    if exec["error"].is_object() {
        assert_eq!(exec["error"]["code"], -32006);
    } else {
        assert_eq!(exec["result"]["result"]["trashedCount"], 0);
        assert!(
            exec["result"]["result"]["skippedProtectedCount"]
                .as_u64()
                .unwrap_or(0)
                >= 1
        );
    }
    assert!(
        nested_file.exists(),
        "excluded child file must never be trashed via ancestor directory cleanup"
    );
}
