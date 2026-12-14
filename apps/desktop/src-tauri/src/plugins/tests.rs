use super::*;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

static NEXT_TMP_ID: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let id = NEXT_TMP_ID.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "aicleaner-plugins-test-{prefix}-{}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn valid_png_bytes() -> Vec<u8> {
    vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52,
    ]
}

fn sample_manifest_bytes(id: &str, version: &str) -> Vec<u8> {
    serde_json::to_vec_pretty(&json!({
        "schemaVersion": "1.0",
        "id": id,
        "kind": "client",
        "version": version,
        "minCoreVersion": "2.0.0",
        "name": "Acme AI",
        "description": "Acme AI cleanup rules",
        "protectedSummary": "Protects auth tokens",
        "platforms": {
            "macos": { "rules": [] }
        }
    }))
    .expect("serialize sample manifest")
}

fn sample_registry_bytes(
    base_url: &str,
    id: &str,
    version: &str,
    files: BTreeMap<String, FileDigest>,
) -> Vec<u8> {
    serde_json::to_vec_pretty(&json!({
        "registryVersion": "1.0",
        "generatedAt": "2026-12-01T00:00:00Z",
        "baseUrl": base_url,
        "plugins": [
            {
                "id": id,
                "kind": "client",
                "version": version,
                "minCoreVersion": "2.0.0",
                "name": "Acme AI",
                "description": "Acme AI cleanup rules",
                "descriptionEn": "Acme AI cleanup rules",
                "platforms": ["macos", "windows", "linux"],
                "hasUninstall": false,
                "files": files
            }
        ]
    }))
    .expect("serialize sample registry")
}

async fn spawn_http_mock_with_builder<F>(
    build_routes: F,
) -> Option<(String, tokio::task::JoinHandle<()>)>
where
    F: FnOnce(&str) -> HashMap<String, Vec<u8>>,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.ok()?;
    let addr = listener.local_addr().ok()?;
    // Probe whether loopback TCP connect is permitted in the current sandbox.
    match tokio::net::TcpStream::connect(addr).await {
        Ok(probe_client) => {
            drop(probe_client);
            let _ = listener.accept().await;
        }
        Err(e) if e.kind() == ErrorKind::PermissionDenied => return None,
        Err(_) => return None,
    }
    let base_url = format!("http://{addr}/");
    let routes = Arc::new(build_routes(&base_url));
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let routes = Arc::clone(&routes);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = socket.read(&mut buf).await else {
                    return;
                };
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                if let Some(body) = routes.get(path) {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(header.as_bytes()).await;
                    let _ = socket.write_all(body).await;
                } else {
                    let _ = socket
                        .write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await;
                }
                let _ = socket.shutdown().await;
            });
        }
    });
    Some((base_url, handle))
}

#[test]
fn sha256_matches_nist_fips_180_4_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
    assert_eq!(
        sha256_hex(
            b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"
        ),
        "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
    );
    assert_eq!(
        sha256_hex(&vec![b'a'; 1_000_000]),
        "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
    );
}

#[test]
fn validates_plugin_ids_and_rejects_traversal_and_windows_reserved_names() {
    for valid in [
        "ab",
        "acme-ai",
        "0-client",
        "a12345678901234567890123456789012345678",
    ] {
        assert!(validate_plugin_id(valid).is_ok(), "should accept {valid}");
    }
    for invalid in [
        "",
        "a",
        "-leading",
        "UpperCase",
        "../escape",
        "a/b",
        "a\\b",
        "has_underscore",
        "has.dot",
        "con",
        "prn",
        "aux",
        "nul",
        "com1",
        "com9",
        "lpt1",
        "lpt9",
        "a123456789012345678901234567890123456789", // 40 chars
    ] {
        let err = validate_plugin_id(invalid).expect_err(&format!("should reject {invalid}"));
        assert_eq!(err.code, "host.plugins.invalidId");
    }
}

#[test]
fn formats_rfc3339_utc_timestamps_accurately() {
    assert_eq!(format_unix_secs_rfc3339(0), "1970-01-01T00:00:00Z");
    assert_eq!(format_unix_secs_rfc3339(1_709_164_800), "2024-02-29T00:00:00Z");
    assert_eq!(format_unix_secs_rfc3339(1_796_083_200), "2026-12-01T00:00:00Z");
}

#[test]
fn resolves_plugins_root_for_sandbox_and_host() {
    let sandbox = plugins_root_from_env(|key| match key {
        "AI_CLEANER_HOME" => Some("/tmp/sandbox-home".to_string()),
        "HOME" => Some("/Users/real".to_string()),
        _ => None,
    })
    .expect("sandbox root");
    assert_eq!(
        sandbox,
        PathBuf::from("/tmp/sandbox-home")
            .join(".aicleaner-data")
            .join("plugins")
    );

    #[cfg(target_os = "macos")]
    {
        let host = plugins_root_from_env(|key| match key {
            "HOME" => Some("/Users/alice".to_string()),
            _ => None,
        })
        .expect("macos host root");
        assert_eq!(
            host,
            PathBuf::from("/Users/alice/Library/Application Support/AICleaner/plugins")
        );
    }
}

#[tokio::test]
async fn fetch_registry_happy_path_and_offline_cache_fallback() {
    let tmp = TempDir::new("registry");
    let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
    let mut files = BTreeMap::new();
    files.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&manifest),
            bytes: manifest.len() as u64,
        },
    );

    let online = Arc::new(AtomicBool::new(true));
    let base_url = "https://example.invalid/plugins/".to_string();
    let registry_url = format!("{base_url}registry.json");
    let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files.clone());

    let online_flag = Arc::clone(&online);
    let reg_url_clone = registry_url.clone();
    let reg_bytes_clone = registry_bytes.clone();
    let manager = PluginManager::with_mock_transport(
        tmp.path().to_path_buf(),
        registry_url.clone(),
        Arc::new(move |url| {
            if !online_flag.load(Ordering::SeqCst) {
                return Err("network offline".to_string());
            }
            if url == reg_url_clone {
                Ok(reg_bytes_clone.clone())
            } else {
                Err(format!("unexpected url: {url}"))
            }
        }),
    );

    let first = manager.fetch_registry(true).await.expect("online fetch");
    assert!(!first.from_cache);
    assert_eq!(first.registry.plugins.len(), 1);
    assert!(tmp.path().join("registry-cache.json").is_file());

    // Go offline and verify fallback returns cached registry.
    online.store(false, Ordering::SeqCst);
    let fallback = manager
        .fetch_registry(true)
        .await
        .expect("offline cache fallback");
    assert!(fallback.from_cache);
    assert!(fallback.cached_at.is_some());
    assert_eq!(fallback.registry.plugins[0].id, "acme-ai");

    // Offline with no cache returns structured registryFetchFailed error.
    let empty_tmp = TempDir::new("registry-no-cache");
    let offline_mgr = PluginManager::with_mock_transport(
        empty_tmp.path().to_path_buf(),
        registry_url,
        Arc::new(|_| Err("connection refused".to_string())),
    );
    let err = offline_mgr
        .fetch_registry(true)
        .await
        .expect_err("must fail without cache");
    assert_eq!(err.code, "host.plugins.registryFetchFailed");
}

#[test]
fn reqwest_client_builds_cleanly_with_rustls_ring_provider() {
    let tmp = TempDir::new("tls-client");
    let manager = PluginManager::with_http_registry(
        tmp.path().to_path_buf(),
        OFFICIAL_REGISTRY_URL.to_string(),
    );
    assert!(manager.build_http_client().is_ok());
}

#[tokio::test]
async fn fetch_and_install_via_loopback_tcp_http_server_when_permitted() {
    let manifest = sample_manifest_bytes("loopback-ai", "1.1.0");
    let logo = valid_png_bytes();
    let mut files = BTreeMap::new();
    files.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&manifest),
            bytes: manifest.len() as u64,
        },
    );
    files.insert(
        "logo.png".to_string(),
        FileDigest {
            sha256: sha256_hex(&logo),
            bytes: logo.len() as u64,
        },
    );

    let manifest_clone = manifest.clone();
    let logo_clone = logo.clone();
    let files_clone = files.clone();
    let Some((base_url, handle)) = spawn_http_mock_with_builder(move |base| {
        let mut routes = HashMap::new();
        routes.insert(
            "/registry.json".to_string(),
            sample_registry_bytes(base, "loopback-ai", "1.1.0", files_clone),
        );
        routes.insert("/loopback-ai/manifest.json".to_string(), manifest_clone);
        routes.insert("/loopback-ai/logo.png".to_string(), logo_clone);
        routes
    })
    .await
    else {
        // Sandbox disallows local TCP bind; mock-transport tests still provide full coverage.
        return;
    };

    let tmp = TempDir::new("loopback-http");
    let manager = PluginManager::with_http_registry(
        tmp.path().to_path_buf(),
        format!("{base_url}registry.json"),
    );

    let fetched = manager
        .fetch_registry(true)
        .await
        .expect("real HTTP fetch_registry");
    assert!(!fetched.from_cache);
    assert_eq!(fetched.registry.plugins[0].id, "loopback-ai");
    let expected_logo_url = png_to_data_url(&logo);
    assert_eq!(
        fetched
            .plugin_icons
            .get("loopback-ai")
            .and_then(|icons| icons.logo_data_url.as_deref()),
        Some(expected_logo_url.as_str())
    );

    let installed = manager
        .install_from_registry("loopback-ai")
        .await
        .expect("real HTTP install_from_registry");
    assert_eq!(installed.id, "loopback-ai");
    assert_eq!(installed.trust_tier, "officialRegistry");
    assert_eq!(installed.manifest_sha256, sha256_hex(&manifest));

    // Stop server and verify offline cache fallback over real Reqwest transport.
    handle.abort();
    let _ = handle.await;
    let cached = manager
        .fetch_registry(true)
        .await
        .expect("offline fallback after server shutdown");
    assert!(cached.from_cache);
    assert!(cached.cached_at.is_some());
    assert_eq!(
        cached
            .plugin_icons
            .get("loopback-ai")
            .and_then(|icons| icons.logo_data_url.as_deref()),
        Some(expected_logo_url.as_str())
    );
}

#[tokio::test]
async fn rejects_non_https_registry_and_base_url_in_production_mode() {
    let tmp = TempDir::new("https-only");
    let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
    let mut files = BTreeMap::new();
    files.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&manifest),
            bytes: manifest.len() as u64,
        },
    );
    let bad_registry =
        sample_registry_bytes("http://insecure.example/plugins/", "acme-ai", "1.0.0", files);
    let manager = PluginManager::with_mock_transport(
        tmp.path().to_path_buf(),
        "https://example.invalid/registry.json".to_string(),
        Arc::new(move |_| Ok(bad_registry.clone())),
    );
    let err = manager
        .fetch_registry(true)
        .await
        .expect_err("must reject http:// baseUrl");
    assert_eq!(err.code, "host.plugins.registryFetchFailed");
}

#[tokio::test]
async fn install_from_registry_happy_path_writes_files_and_preserves_enabled_state() {
    let tmp = TempDir::new("install-ok");
    let manifest = sample_manifest_bytes("acme-ai", "1.2.3");
    let logo = valid_png_bytes();
    let i18n_en = br#"{"name":"Acme AI"}"#.to_vec();

    let mut files = BTreeMap::new();
    files.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&manifest),
            bytes: manifest.len() as u64,
        },
    );
    files.insert(
        "logo.png".to_string(),
        FileDigest {
            sha256: sha256_hex(&logo),
            bytes: logo.len() as u64,
        },
    );
    files.insert(
        "i18n/en.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&i18n_en),
            bytes: i18n_en.len() as u64,
        },
    );

    let base_url = "https://example.invalid/plugins/".to_string();
    let registry_url = format!("{base_url}registry.json");
    let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.2.3", files);

    let mut responses = HashMap::new();
    responses.insert(registry_url.clone(), registry_bytes);
    responses.insert(format!("{base_url}acme-ai/manifest.json"), manifest.clone());
    responses.insert(format!("{base_url}acme-ai/logo.png"), logo.clone());
    responses.insert(format!("{base_url}acme-ai/i18n/en.json"), i18n_en.clone());

    let manager = PluginManager::with_mock_transport(
        tmp.path().to_path_buf(),
        registry_url,
        Arc::new(move |url| {
            responses
                .get(url)
                .cloned()
                .ok_or_else(|| format!("404: {url}"))
        }),
    );

    let installed = manager
        .install_from_registry("acme-ai")
        .await
        .expect("install acme-ai");
    assert_eq!(installed.id, "acme-ai");
    assert_eq!(installed.version, "1.2.3");
    assert_eq!(installed.trust_tier, "officialRegistry");
    assert_eq!(installed.manifest_sha256, sha256_hex(&manifest));

    let pack_dir = tmp.path().join("installed").join("acme-ai");
    assert_eq!(fs::read(pack_dir.join("manifest.json")).unwrap(), manifest);
    assert_eq!(fs::read(pack_dir.join("logo.png")).unwrap(), logo);
    assert_eq!(fs::read(pack_dir.join("i18n/en.json")).unwrap(), i18n_en);

    let state_raw = fs::read_to_string(tmp.path().join("plugins-state.json")).unwrap();
    let state_json: Value = serde_json::from_str(&state_raw).unwrap();
    assert_eq!(state_json["schemaVersion"], 1);
    assert_eq!(state_json["plugins"]["acme-ai"]["enabled"], true);
    assert_eq!(
        state_json["plugins"]["acme-ai"]["trustTier"],
        "officialRegistry"
    );
    assert_eq!(
        state_json["plugins"]["acme-ai"]["manifestSha256"],
        installed.manifest_sha256
    );
    assert!(state_json["plugins"]["acme-ai"]["installedAt"].is_string());

    let installed_json = serde_json::to_value(&installed).unwrap();
    assert_eq!(installed_json["trustTier"], "officialRegistry");
    assert_eq!(installed_json["manifestSha256"], installed.manifest_sha256);

    let mut state: PluginStateFile = serde_json::from_str(&state_raw).unwrap();
    assert_eq!(state.schema_version, 1);
    let record = state.plugins.get_mut("acme-ai").expect("state record");
    assert!(record.enabled);
    assert_eq!(record.trust_tier, "officialRegistry");
    assert_eq!(
        record.manifest_sha256.as_deref(),
        Some(installed.manifest_sha256.as_str())
    );
    assert!(record.installed_at.is_some());

    // Missing plugin returns host.plugins.notFoundInRegistry.
    let missing_err = manager
        .install_from_registry("nonexistent-pack")
        .await
        .expect_err("must report notFoundInRegistry");
    assert_eq!(missing_err.code, "host.plugins.notFoundInRegistry");

    // Disable plugin and re-install from registry: enabled: false must be preserved.
    record.enabled = false;
    fs::write(
        tmp.path().join("plugins-state.json"),
        serde_json::to_vec_pretty(&state).unwrap(),
    )
    .unwrap();
    manager
        .install_from_registry("acme-ai")
        .await
        .expect("re-install acme-ai");
    let updated: PluginStateFile = serde_json::from_str(
        &fs::read_to_string(tmp.path().join("plugins-state.json")).unwrap(),
    )
    .unwrap();
    assert!(!updated.plugins["acme-ai"].enabled);
}

#[tokio::test]
async fn install_from_registry_rolls_back_on_sha256_mismatch() {
    let tmp = TempDir::new("install-sha-mismatch");
    let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
    let mut files = BTreeMap::new();
    files.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: "0".repeat(64),
            bytes: manifest.len() as u64,
        },
    );
    let base_url = "https://example.invalid/plugins/".to_string();
    let registry_url = format!("{base_url}registry.json");
    let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files);

    let mut responses = HashMap::new();
    responses.insert(registry_url.clone(), registry_bytes);
    responses.insert(format!("{base_url}acme-ai/manifest.json"), manifest);

    let manager = PluginManager::with_mock_transport(
        tmp.path().to_path_buf(),
        registry_url,
        Arc::new(move |url| {
            responses
                .get(url)
                .cloned()
                .ok_or_else(|| format!("404: {url}"))
        }),
    );

    let err = manager
        .install_from_registry("acme-ai")
        .await
        .expect_err("must fail on sha256 mismatch");
    assert_eq!(err.code, "host.plugins.checksumMismatch");
    assert!(!tmp.path().join("installed").join("acme-ai").exists());
    // Staging directory must be cleaned up on error.
    let staging_entries = fs::read_dir(tmp.path().join(".staging"))
        .map(|iter| iter.count())
        .unwrap_or(0);
    assert_eq!(staging_entries, 0);
}

#[tokio::test]
async fn install_from_registry_rejects_disallowed_filename_and_manifest_id_mismatch() {
    let tmp = TempDir::new("install-disallowed");
    let manifest = sample_manifest_bytes("acme-ai", "1.0.0");
    let evil = b"owned".to_vec();
    let mut files = BTreeMap::new();
    files.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&manifest),
            bytes: manifest.len() as u64,
        },
    );
    files.insert(
        "../evil.txt".to_string(),
        FileDigest {
            sha256: sha256_hex(&evil),
            bytes: evil.len() as u64,
        },
    );
    let base_url = "https://example.invalid/plugins/".to_string();
    let registry_url = format!("{base_url}registry.json");
    let registry_bytes = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files);

    let mut responses = HashMap::new();
    responses.insert(registry_url.clone(), registry_bytes);

    let manager = PluginManager::with_mock_transport(
        tmp.path().to_path_buf(),
        registry_url.clone(),
        Arc::new(move |url| {
            responses
                .get(url)
                .cloned()
                .ok_or_else(|| format!("404: {url}"))
        }),
    );

    let err = manager
        .install_from_registry("acme-ai")
        .await
        .expect_err("must reject ../evil.txt");
    assert_eq!(err.code, "host.plugins.disallowedFile");
    assert!(!tmp.path().join("installed").join("acme-ai").exists());

    // Also verify manifest.id mismatch is rejected.
    let tmp2 = TempDir::new("install-id-mismatch");
    let wrong_manifest = sample_manifest_bytes("other-id", "1.0.0");
    let mut files2 = BTreeMap::new();
    files2.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&wrong_manifest),
            bytes: wrong_manifest.len() as u64,
        },
    );
    let reg2 = sample_registry_bytes(&base_url, "acme-ai", "1.0.0", files2);
    let mut resp2 = HashMap::new();
    resp2.insert(registry_url.clone(), reg2);
    resp2.insert(format!("{base_url}acme-ai/manifest.json"), wrong_manifest);
    let mgr2 = PluginManager::with_mock_transport(
        tmp2.path().to_path_buf(),
        registry_url,
        Arc::new(move |url| resp2.get(url).cloned().ok_or_else(|| format!("404: {url}"))),
    );
    let err2 = mgr2
        .install_from_registry("acme-ai")
        .await
        .expect_err("must reject manifest id mismatch");
    assert_eq!(err2.code, "host.plugins.manifestIdMismatch");
    assert!(!tmp2.path().join("installed").join("acme-ai").exists());
}

#[test]
fn import_local_supports_directory_and_single_manifest_and_rejects_bad_png_and_symlinks() {
    let tmp = TempDir::new("import-local");
    let manager = PluginManager::with_mock_transport(
        tmp.path().join("plugins"),
        OFFICIAL_REGISTRY_URL.to_string(),
        Arc::new(|_| Err("offline".to_string())),
    );

    // 1. Directory import copies only whitelisted files.
    let src_dir = tmp.path().join("src-dir");
    fs::create_dir_all(src_dir.join("i18n")).unwrap();
    let manifest = sample_manifest_bytes("local-pack", "0.1.0");
    let logo = valid_png_bytes();
    fs::write(src_dir.join("manifest.json"), &manifest).unwrap();
    fs::write(src_dir.join("logo.png"), &logo).unwrap();
    fs::write(src_dir.join("i18n/en.json"), br#"{"name":"Local"}"#).unwrap();
    fs::write(src_dir.join("ignored.txt"), b"do not copy").unwrap();

    let res = manager.import_local(&src_dir).expect("import directory");
    assert_eq!(res.id, "local-pack");
    assert_eq!(res.trust_tier, "localUnverified");
    let installed_dir = tmp.path().join("plugins/installed/local-pack");
    assert!(installed_dir.join("manifest.json").is_file());
    assert!(installed_dir.join("logo.png").is_file());
    assert!(installed_dir.join("i18n/en.json").is_file());
    assert!(!installed_dir.join("ignored.txt").exists());

    // 2. Single manifest.json import.
    let single_dir = tmp.path().join("single-src");
    fs::create_dir_all(&single_dir).unwrap();
    let single_manifest_path = single_dir.join("manifest.json");
    let single_manifest = sample_manifest_bytes("single-pack", "0.2.0");
    fs::write(&single_manifest_path, &single_manifest).unwrap();
    let single_res = manager
        .import_local(&single_manifest_path)
        .expect("import single manifest.json");
    assert_eq!(single_res.id, "single-pack");
    assert_eq!(single_res.version, "0.2.0");
    assert_eq!(single_res.trust_tier, "localUnverified");

    // 3. Invalid PNG magic rejection.
    let bad_png_dir = tmp.path().join("bad-png");
    fs::create_dir_all(&bad_png_dir).unwrap();
    fs::write(
        bad_png_dir.join("manifest.json"),
        sample_manifest_bytes("bad-png-pack", "0.1.0"),
    )
    .unwrap();
    fs::write(bad_png_dir.join("logo.png"), b"not a real png").unwrap();
    let err = manager
        .import_local(&bad_png_dir)
        .expect_err("must reject invalid PNG");
    assert_eq!(err.code, "host.plugins.invalidPng");
    assert!(!tmp.path().join("plugins/installed/bad-png-pack").exists());

    // 4. Oversized asset rejection.
    let big_png_dir = tmp.path().join("big-png");
    fs::create_dir_all(&big_png_dir).unwrap();
    fs::write(
        big_png_dir.join("manifest.json"),
        sample_manifest_bytes("big-png-pack", "0.1.0"),
    )
    .unwrap();
    let mut oversized = valid_png_bytes();
    oversized.resize(MAX_ASSET_BYTES + 1, 0);
    fs::write(big_png_dir.join("logo.png"), &oversized).unwrap();
    let err = manager
        .import_local(&big_png_dir)
        .expect_err("must reject oversized logo.png");
    assert_eq!(err.code, "host.plugins.fileTooLarge");

    // 5. Unix symlink rejection (root dir, asset file, and i18n directory).
    #[cfg(unix)]
    {
        let link_path = tmp.path().join("symlink-src");
        std::os::unix::fs::symlink(&src_dir, &link_path).unwrap();
        let err = manager
            .import_local(&link_path)
            .expect_err("must reject symlink root");
        assert_eq!(err.code, "host.plugins.symlinkRejected");

        let sym_i18n_dir = tmp.path().join("sym-i18n");
        fs::create_dir_all(&sym_i18n_dir).unwrap();
        fs::write(
            sym_i18n_dir.join("manifest.json"),
            sample_manifest_bytes("sym-i18n-pack", "0.1.0"),
        )
        .unwrap();
        std::os::unix::fs::symlink(src_dir.join("i18n"), sym_i18n_dir.join("i18n")).unwrap();
        let err = manager
            .import_local(&sym_i18n_dir)
            .expect_err("must reject symlink i18n dir");
        assert_eq!(err.code, "host.plugins.symlinkRejected");
        assert!(!tmp.path().join("plugins/installed/sym-i18n-pack").exists());

        let sym_logo_dir = tmp.path().join("sym-logo");
        fs::create_dir_all(&sym_logo_dir).unwrap();
        fs::write(
            sym_logo_dir.join("manifest.json"),
            sample_manifest_bytes("sym-logo-pack", "0.1.0"),
        )
        .unwrap();
        std::os::unix::fs::symlink(src_dir.join("logo.png"), sym_logo_dir.join("logo.png"))
            .unwrap();
        let err = manager
            .import_local(&sym_logo_dir)
            .expect_err("must reject symlink logo.png");
        assert_eq!(err.code, "host.plugins.symlinkRejected");
        assert!(!tmp.path().join("plugins/installed/sym-logo-pack").exists());
    }
}

#[test]
fn remove_deletes_installed_dir_and_state_entry_and_rejects_traversal() {
    let tmp = TempDir::new("remove");
    let plugins_root = tmp.path().join("plugins");
    let manager = PluginManager::with_mock_transport(
        plugins_root.clone(),
        OFFICIAL_REGISTRY_URL.to_string(),
        Arc::new(|_| Err("offline".to_string())),
    );

    let src_dir = tmp.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();
    fs::write(
        src_dir.join("manifest.json"),
        sample_manifest_bytes("removable-pack", "1.0.0"),
    )
    .unwrap();
    manager.import_local(&src_dir).expect("import");

    let err = manager
        .remove("../outside")
        .expect_err("must reject traversal");
    assert_eq!(err.code, "host.plugins.invalidId");

    manager.remove("removable-pack").expect("remove pack");
    assert!(!plugins_root.join("installed/removable-pack").exists());
    let state: PluginStateFile = serde_json::from_str(
        &fs::read_to_string(plugins_root.join("plugins-state.json")).unwrap(),
    )
    .unwrap();
    assert!(!state.plugins.contains_key("removable-pack"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_installs_preserve_both_entries_in_state() {
    let tmp = TempDir::new("concurrent-installs");
    let alpha_manifest = sample_manifest_bytes("alpha-ai", "1.0.0");
    let beta_manifest = sample_manifest_bytes("beta-ai", "2.0.0");
    let alpha_sha = sha256_hex(&alpha_manifest);
    let beta_sha = sha256_hex(&beta_manifest);

    let base_url = "https://example.invalid/plugins/".to_string();
    let registry_url = format!("{base_url}registry.json");
    let registry_bytes = serde_json::to_vec_pretty(&json!({
        "registryVersion": "1.0",
        "generatedAt": "2026-12-01T00:00:00Z",
        "baseUrl": base_url,
        "plugins": [
            {
                "id": "alpha-ai",
                "kind": "client",
                "version": "1.0.0",
                "minCoreVersion": "2.0.0",
                "name": "Alpha AI",
                "description": "Alpha rules",
                "platforms": ["macos", "windows", "linux"],
                "hasUninstall": false,
                "files": {
                    "manifest.json": {
                        "sha256": alpha_sha,
                        "bytes": alpha_manifest.len()
                    }
                }
            },
            {
                "id": "beta-ai",
                "kind": "client",
                "version": "2.0.0",
                "minCoreVersion": "2.0.0",
                "name": "Beta AI",
                "description": "Beta rules",
                "platforms": ["macos", "windows", "linux"],
                "hasUninstall": false,
                "files": {
                    "manifest.json": {
                        "sha256": beta_sha,
                        "bytes": beta_manifest.len()
                    }
                }
            }
        ]
    }))
    .unwrap();

    let mut responses = HashMap::new();
    responses.insert(registry_url.clone(), registry_bytes);
    responses.insert(
        format!("{base_url}alpha-ai/manifest.json"),
        alpha_manifest.clone(),
    );
    responses.insert(
        format!("{base_url}beta-ai/manifest.json"),
        beta_manifest.clone(),
    );
    let responses = Arc::new(responses);

    let make_manager = |resp: Arc<HashMap<String, Vec<u8>>>| {
        PluginManager::with_mock_transport(
            tmp.path().to_path_buf(),
            registry_url.clone(),
            Arc::new(move |url| resp.get(url).cloned().ok_or_else(|| format!("404: {url}"))),
        )
    };

    let m1 = Arc::new(make_manager(Arc::clone(&responses)));
    let m2 = Arc::new(make_manager(responses));

    let (r1, r2) = tokio::join!(
        tokio::spawn(async move { m1.install_from_registry("alpha-ai").await }),
        tokio::spawn(async move { m2.install_from_registry("beta-ai").await }),
    );
    let res_alpha = r1.expect("alpha task").expect("install alpha-ai");
    let res_beta = r2.expect("beta task").expect("install beta-ai");
    assert_eq!(res_alpha.manifest_sha256, alpha_sha);
    assert_eq!(res_beta.manifest_sha256, beta_sha);

    assert!(tmp.path().join("installed/alpha-ai/manifest.json").is_file());
    assert!(tmp.path().join("installed/beta-ai/manifest.json").is_file());

    let state: PluginStateFile = serde_json::from_str(
        &fs::read_to_string(tmp.path().join("plugins-state.json")).unwrap(),
    )
    .unwrap();
    let alpha_rec = state.plugins.get("alpha-ai").expect("alpha-ai in state");
    let beta_rec = state.plugins.get("beta-ai").expect("beta-ai in state");
    assert_eq!(alpha_rec.trust_tier, "officialRegistry");
    assert_eq!(alpha_rec.manifest_sha256.as_deref(), Some(alpha_sha.as_str()));
    assert_eq!(beta_rec.trust_tier, "officialRegistry");
    assert_eq!(beta_rec.manifest_sha256.as_deref(), Some(beta_sha.as_str()));
}

#[test]
fn malformed_state_entry_is_skipped_without_wiping_valid_siblings() {
    let tmp = TempDir::new("malformed-state-entry");
    let plugins_root = tmp.path().join("plugins");
    fs::create_dir_all(&plugins_root).unwrap();

    let keep_sha = sha256_hex(b"keep-manifest");
    let seeded_state = json!({
        "schemaVersion": 1,
        "plugins": {
            "keep-ai": {
                "enabled": false,
                "trustTier": "officialRegistry",
                "manifestSha256": keep_sha,
                "installedAt": "2026-12-01T00:00:00Z"
            },
            "broken-str": "not-an-object",
            "broken-type": {
                "enabled": "not-a-bool",
                "trustTier": "officialRegistry"
            }
        }
    });
    fs::write(
        plugins_root.join("plugins-state.json"),
        serde_json::to_vec_pretty(&seeded_state).unwrap(),
    )
    .unwrap();

    let manager = PluginManager::with_mock_transport(
        plugins_root.clone(),
        OFFICIAL_REGISTRY_URL.to_string(),
        Arc::new(|_| Err("offline".to_string())),
    );

    let src_dir = tmp.path().join("new-pack-src");
    fs::create_dir_all(&src_dir).unwrap();
    fs::write(
        src_dir.join("manifest.json"),
        sample_manifest_bytes("new-pack", "1.0.0"),
    )
    .unwrap();
    manager.import_local(&src_dir).expect("import new-pack");

    let state: PluginStateFile = serde_json::from_str(
        &fs::read_to_string(plugins_root.join("plugins-state.json")).unwrap(),
    )
    .unwrap();
    let kept = state.plugins.get("keep-ai").expect("keep-ai must survive");
    assert!(!kept.enabled);
    assert_eq!(kept.trust_tier, "officialRegistry");
    assert_eq!(kept.manifest_sha256.as_deref(), Some(keep_sha.as_str()));
    assert!(state.plugins.contains_key("new-pack"));
    assert!(!state.plugins.contains_key("broken-str"));
    assert!(!state.plugins.contains_key("broken-type"));

    manager.remove("new-pack").expect("remove new-pack");
    let after_remove: PluginStateFile = serde_json::from_str(
        &fs::read_to_string(plugins_root.join("plugins-state.json")).unwrap(),
    )
    .unwrap();
    assert!(after_remove.plugins.contains_key("keep-ai"));
    assert!(!after_remove.plugins.contains_key("new-pack"));
}

#[cfg(unix)]
#[test]
fn symlinked_state_file_returns_error_without_clobbering_target() {
    let tmp = TempDir::new("symlink-state");
    let plugins_root = tmp.path().join("plugins");
    fs::create_dir_all(&plugins_root).unwrap();

    let outside_target = tmp.path().join("outside-secret.json");
    fs::write(&outside_target, b"do-not-overwrite").unwrap();
    std::os::unix::fs::symlink(&outside_target, plugins_root.join("plugins-state.json"))
        .unwrap();

    let manager = PluginManager::with_mock_transport(
        plugins_root.clone(),
        OFFICIAL_REGISTRY_URL.to_string(),
        Arc::new(|_| Err("offline".to_string())),
    );

    let src_dir = tmp.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();
    fs::write(
        src_dir.join("manifest.json"),
        sample_manifest_bytes("blocked-pack", "1.0.0"),
    )
    .unwrap();

    let import_err = manager
        .import_local(&src_dir)
        .expect_err("import must reject symlinked plugins-state.json");
    assert_eq!(import_err.code, "host.plugins.symlinkRejected");
    assert!(!plugins_root.join("installed/blocked-pack").exists());
    assert_eq!(fs::read(&outside_target).unwrap(), b"do-not-overwrite");

    let remove_err = manager
        .remove("blocked-pack")
        .expect_err("remove must reject symlinked plugins-state.json");
    assert_eq!(remove_err.code, "host.plugins.symlinkRejected");
    assert_eq!(fs::read(&outside_target).unwrap(), b"do-not-overwrite");
}

#[test]
fn verifies_registry_signature_and_rejects_tampering() {
    // RFC 8032 test vector 1 (empty message).
    let key = decode_hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        .unwrap()
        .try_into()
        .unwrap();
    let sig = "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";
    assert!(verify_registry_signature(b"", sig, &key).is_ok());
    assert!(verify_registry_signature(b"x", sig, &key).is_err());
    assert!(verify_registry_signature(b"", "zz", &key).is_err());
    assert!(verify_registry_signature(b"", &sig[2..], &key).is_err());
    assert_eq!(decode_hex(REGISTRY_PUBLIC_KEY_HEX).unwrap().len(), 32);
}

#[tokio::test]
async fn fetch_registry_enforces_ed25519_signature_and_falls_back_to_cache_on_tamper() {
    use ring::signature::{Ed25519KeyPair, KeyPair};
    let rng = ring::rand::SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
    let pub_key: [u8; 32] = key_pair.public_key().as_ref().try_into().unwrap();

    let registry_url = OFFICIAL_REGISTRY_URL.to_string();
    let sig_url = format!("{registry_url}.sig");
    let valid_body = serde_json::to_vec(&json!({
        "registryVersion": "1.0",
        "generatedAt": "2026-12-13T00:00:00Z",
        "baseUrl": "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/",
        "plugins": []
    }))
    .unwrap();
    let valid_sig_hex: String = key_pair
        .sign(&valid_body)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    // 1. Missing/invalid signature without cache must fail.
    let tmp_err = TempDir::new("registry-sig-err");
    let reg_url_clone = registry_url.clone();
    let valid_body_clone = valid_body.clone();
    let failing_mgr = PluginManager::with_mock_transport(
        tmp_err.path().join("plugins"),
        registry_url.clone(),
        std::sync::Arc::new(move |url| {
            if url == reg_url_clone {
                Ok(valid_body_clone.clone())
            } else {
                Err("404 not found".to_string())
            }
        }),
    )
    .with_registry_public_key(pub_key);
    let err = failing_mgr
        .fetch_registry(true)
        .await
        .expect_err("missing .sig with no cache must fail");
    assert_eq!(err.code, "host.plugins.registryFetchFailed");

    // 2. Valid signature succeeds and writes local cache.
    let tmp_ok = TempDir::new("registry-sig-ok");
    let root_ok = tmp_ok.path().join("plugins");
    let reg_url_2 = registry_url.clone();
    let sig_url_2 = sig_url.clone();
    let valid_body_2 = valid_body.clone();
    let valid_sig_2 = format!("{valid_sig_hex}\n").into_bytes();
    let ok_mgr = PluginManager::with_mock_transport(
        root_ok.clone(),
        registry_url.clone(),
        std::sync::Arc::new(move |url| {
            if url == reg_url_2 {
                Ok(valid_body_2.clone())
            } else if url == sig_url_2 {
                Ok(valid_sig_2.clone())
            } else {
                Err(format!("unexpected url: {url}"))
            }
        }),
    )
    .with_registry_public_key(pub_key);
    let fetched = ok_mgr
        .fetch_registry(true)
        .await
        .expect("valid signed registry must succeed");
    assert!(!fetched.from_cache);

    // 3. Tampered body on force refresh must be rejected and fall back to verified cache.
    let tampered_body = serde_json::to_vec(&json!({
        "registryVersion": "1.0",
        "generatedAt": "2026-12-13T01:00:00Z",
        "baseUrl": "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/",
        "plugins": []
    }))
    .unwrap();
    let reg_url_3 = registry_url.clone();
    let sig_url_3 = sig_url.clone();
    let valid_sig_3 = format!("{valid_sig_hex}\n").into_bytes();
    let tamper_mgr = PluginManager::with_mock_transport(
        root_ok,
        registry_url,
        std::sync::Arc::new(move |url| {
            if url == reg_url_3 {
                Ok(tampered_body.clone())
            } else if url == sig_url_3 {
                Ok(valid_sig_3.clone())
            } else {
                Err(format!("unexpected url: {url}"))
            }
        }),
    )
    .with_registry_public_key(pub_key);
    let fallback = tamper_mgr
        .fetch_registry(true)
        .await
        .expect("tampered refresh should fall back to previously cached verified registry");
    assert!(fallback.from_cache);
    assert_eq!(fallback.registry.generated_at, "2026-12-13T00:00:00Z");
}

#[test]
fn base64_encodes_rfc4648_vectors() {
    assert_eq!(base64_encode(b""), "");
    assert_eq!(base64_encode(b"f"), "Zg==");
    assert_eq!(base64_encode(b"fo"), "Zm8=");
    assert_eq!(base64_encode(b"foo"), "Zm9v");
    assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
    assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
    assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
}

#[tokio::test]
async fn fetch_registry_hydrates_caches_verifies_and_prunes_plugin_icons() {
    let tmp = TempDir::new("registry-icons");
    let manifest = sample_manifest_bytes("themed-ai", "1.0.0");
    let mut light_png = valid_png_bytes();
    light_png.extend_from_slice(b"light");
    let mut dark_png = valid_png_bytes();
    dark_png.extend_from_slice(b"dark");
    let fake_svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec();

    let light_sha = sha256_hex(&light_png);
    let dark_sha = sha256_hex(&dark_png);
    let fake_svg_sha = sha256_hex(&fake_svg);

    // Pre-seed a stale icon cache entry to verify live fetches prune unused icons.
    let stale_cache_file = tmp
        .path()
        .join("icon-cache")
        .join("0000000000000000000000000000000000000000000000000000000000000000.png");
    write_file_atomic(&stale_cache_file, &valid_png_bytes()).unwrap();

    let mut files = BTreeMap::new();
    files.insert(
        "manifest.json".to_string(),
        FileDigest {
            sha256: sha256_hex(&manifest),
            bytes: manifest.len() as u64,
        },
    );
    files.insert(
        "logo-light.png".to_string(),
        FileDigest {
            sha256: light_sha.clone(),
            bytes: light_png.len() as u64,
        },
    );
    files.insert(
        "logo-dark.png".to_string(),
        FileDigest {
            sha256: dark_sha.clone(),
            bytes: dark_png.len() as u64,
        },
    );
    // Declared logo.png points at non-PNG SVG bytes (even with matching sha256) -> must be rejected.
    files.insert(
        "logo.png".to_string(),
        FileDigest {
            sha256: fake_svg_sha.clone(),
            bytes: fake_svg.len() as u64,
        },
    );

    let base_url = "https://example.invalid/plugins/".to_string();
    let registry_url = format!("{base_url}registry.json");
    let registry_bytes = sample_registry_bytes(&base_url, "themed-ai", "1.0.0", files);

    let online = Arc::new(AtomicBool::new(true));
    let icon_fetches = Arc::new(AtomicU64::new(0));
    let online_flag = Arc::clone(&online);
    let icon_fetches_clone = Arc::clone(&icon_fetches);
    let reg_url_clone = registry_url.clone();
    let light_url = format!("{base_url}themed-ai/logo-light.png");
    let dark_url = format!("{base_url}themed-ai/logo-dark.png");
    let bad_url = format!("{base_url}themed-ai/logo.png");
    let light_bytes = light_png.clone();
    let dark_bytes = dark_png.clone();
    let bad_bytes = fake_svg.clone();

    let manager = PluginManager::with_mock_transport(
        tmp.path().to_path_buf(),
        registry_url,
        Arc::new(move |url| {
            if !online_flag.load(Ordering::SeqCst) {
                return Err("offline".to_string());
            }
            if url == reg_url_clone {
                Ok(registry_bytes.clone())
            } else if url == light_url {
                icon_fetches_clone.fetch_add(1, Ordering::SeqCst);
                Ok(light_bytes.clone())
            } else if url == dark_url {
                icon_fetches_clone.fetch_add(1, Ordering::SeqCst);
                Ok(dark_bytes.clone())
            } else if url == bad_url {
                icon_fetches_clone.fetch_add(1, Ordering::SeqCst);
                Ok(bad_bytes.clone())
            } else {
                Err(format!("unexpected url: {url}"))
            }
        }),
    );

    let first = manager.fetch_registry(true).await.expect("online fetch");
    assert!(!first.from_cache);
    let icons = first
        .plugin_icons
        .get("themed-ai")
        .expect("themed-ai icons hydrated");
    assert_eq!(
        icons.logo_light_data_url.as_deref(),
        Some(png_to_data_url(&light_png).as_str())
    );
    assert_eq!(
        icons.logo_dark_data_url.as_deref(),
        Some(png_to_data_url(&dark_png).as_str())
    );
    assert!(
        icons.logo_data_url.is_none(),
        "non-PNG SVG payload must be dropped"
    );
    assert!(tmp.path().join("icon-cache").join(format!("{light_sha}.png")).is_file());
    assert!(tmp.path().join("icon-cache").join(format!("{dark_sha}.png")).is_file());
    assert!(!tmp.path().join("icon-cache").join(format!("{fake_svg_sha}.png")).exists());
    assert!(!stale_cache_file.exists(), "stale icon cache file must be pruned");

    // Go offline and verify cached icons are served with zero additional network requests.
    let fetches_before_offline = icon_fetches.load(Ordering::SeqCst);
    online.store(false, Ordering::SeqCst);
    let offline = manager.fetch_registry(true).await.expect("offline fallback");
    assert!(offline.from_cache);
    assert_eq!(icon_fetches.load(Ordering::SeqCst), fetches_before_offline);
    let offline_icons = offline
        .plugin_icons
        .get("themed-ai")
        .expect("cached icons available offline");
    assert_eq!(
        offline_icons.logo_light_data_url.as_deref(),
        Some(png_to_data_url(&light_png).as_str())
    );
    assert_eq!(
        offline_icons.logo_dark_data_url.as_deref(),
        Some(png_to_data_url(&dark_png).as_str())
    );
}

#[test]
fn allows_japanese_locale_pack_file_and_pins_registry_origin() {
    assert!(ALLOWED_PACK_FILES.contains(&"i18n/ja.json"));
    assert!(max_bytes_for_file("i18n/ja.json").is_some());
    assert!(validate_base_url(
        "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/packs/",
        OFFICIAL_REGISTRY_URL,
        false
    )
    .is_ok());
    assert!(validate_base_url(
        "https://evil.example.com/packs/",
        OFFICIAL_REGISTRY_URL,
        false
    )
    .is_err());
    assert!(validate_base_url(
        "https://raw.githubusercontent.com/attacker/evil-repo/main/packs/",
        OFFICIAL_REGISTRY_URL,
        false
    )
    .is_err());
    assert!(validate_base_url(
        "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/../../../attacker/evil/",
        OFFICIAL_REGISTRY_URL,
        false
    )
    .is_err());
    assert!(extract_url_origin("https://user@raw.githubusercontent.com/a").is_none());
}
