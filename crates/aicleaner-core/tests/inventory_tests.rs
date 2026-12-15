use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aicleaner_core::inventory::{
    InventoryCleaner, InventoryCleanerError, InventorySourceCatalog, InventorySourceKind,
    InventorySourceStatus, InventoryTrustTier, McpConfigFormat, McpConfigReader,
    McpHealthEvaluator, McpHealthStatus, McpLauncherKind, McpTransport, PlannedRemovalKind,
    ResolvedInventorySource, SkillDedupeGroupKind, SkillDedupePlanner, SkillDependencyChecker,
    SkillInventoryScanner, SkillKeepRule,
};
use aicleaner_core::platform::{
    FileTimestamp, PlatformAdapter, PlatformKind, PlatformPath, SandboxPlatformAdapter,
};
use aicleaner_core::process::{ProcessLaunching, ProcessRunResult};
use aicleaner_core::safety::{PlatformTrashPerformer, SafetyGuard, TrashCleaner};
use aicleaner_core::storage::{
    DeclaredInventorySource, InstalledPluginSnapshot, PluginKind, PluginLoadStatus,
    PluginTrustTier,
};

struct TempDirGuard {
    root: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "aicleaner-inventory-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let canonical = fs::canonicalize(&root).unwrap_or(root);
        let cleaned = PlatformPath::to_path_buf(&PlatformPath::normalize_path(&canonical));
        Self { root: cleaned }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn make_sandbox(tmp: &TempDirGuard) -> Arc<dyn PlatformAdapter> {
    let home = tmp.root.join("home");
    let data = tmp.root.join("data");
    let trash = tmp.root.join("trash");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&trash).unwrap();
    let mut sb = SandboxPlatformAdapter::new(home).with_platform(PlatformKind::current());
    sb.custom_user_data_directory = Some(data);
    sb.mock_trash_directory = Some(trash);
    Arc::new(sb)
}

struct StubLauncher {
    found_commands: HashSet<String>,
    unavailable_commands: HashSet<String>,
}

impl ProcessLaunching for StubLauncher {
    fn run(
        &self,
        _executable: &Path,
        arguments: &[String],
        _environment: &BTreeMap<String, String>,
        _timeout: Duration,
        _output_limit: usize,
    ) -> Option<ProcessRunResult> {
        let cmd = arguments.last()?.as_str();
        if self.unavailable_commands.contains(cmd) {
            return None;
        }
        if self.found_commands.contains(cmd) {
            Some(ProcessRunResult {
                exit_code: 0,
                standard_output: format!("/usr/bin/{cmd}\n"),
                standard_error: String::new(),
                timed_out: false,
            })
        } else {
            Some(ProcessRunResult {
                exit_code: 1,
                standard_output: String::new(),
                standard_error: String::new(),
                timed_out: false,
            })
        }
    }
}

#[test]
fn source_catalog_enforces_three_gates_trust_tiers_and_shared_agents_library() {
    let tmp = TempDirGuard::new("catalog");
    let platform = make_sandbox(&tmp);
    let safety_guard = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());

    // Disable `claude-code`, try to disable `agents` (must stay active!)
    let mut disabled = HashSet::new();
    disabled.insert("claude-code".to_string());
    disabled.insert("agents".to_string());

    let local_plugin = InstalledPluginSnapshot {
        id: "acme-local".to_string(),
        kind: PluginKind::Client,
        extends_client_id: None,
        version: "1.0.0".to_string(),
        name: "Acme Local".to_string(),
        description: String::new(),
        author: Some("Test".to_string()),
        homepage: None,
        trust_tier: PluginTrustTier::LocalUnverified,
        enabled: true,
        status: PluginLoadStatus::Active,
        error_reason: None,
        error_message: None,
        dropped_rules: Vec::new(),
        rule_count: 0,
        has_uninstall: false,
        uninstall_active: false,
        tampered: false,
        accent_color: None,
        logo_data_url: None,
        logo_light_data_url: None,
        logo_dark_data_url: None,
        locales: BTreeMap::new(),
        inventory_sources: vec![
            // Valid skillsRoot -> accepted with LocalUnverified & allows_cleanup=false
            DeclaredInventorySource {
                kind: InventorySourceKind::SkillsRoot,
                path: "{home}/.acme/skills".to_string(),
                format: None,
                servers: None,
            },
            // Invalid skillsRoot name (not "skills") -> rejected
            DeclaredInventorySource {
                kind: InventorySourceKind::SkillsRoot,
                path: "{home}/.acme/plugins".to_string(),
                format: None,
                servers: None,
            },
            // Blocked MCP credential filename -> rejected
            DeclaredInventorySource {
                kind: InventorySourceKind::McpConfig,
                path: "{home}/.acme/auth.json".to_string(),
                format: Some(McpConfigFormat::Json),
                servers: Some(vec!["mcpServers".to_string()]),
            },
            // Path traversal -> rejected
            DeclaredInventorySource {
                kind: InventorySourceKind::McpConfig,
                path: "{home}/../escape/mcp.json".to_string(),
                format: Some(McpConfigFormat::Json),
                servers: Some(vec!["mcpServers".to_string()]),
            },
            // Extension mismatch -> rejected
            DeclaredInventorySource {
                kind: InventorySourceKind::McpConfig,
                path: "{home}/.acme/mcp.toml".to_string(),
                format: Some(McpConfigFormat::Json),
                servers: Some(vec!["mcpServers".to_string()]),
            },
        ],
    };

    let (accepted, rejected) =
        InventorySourceCatalog::resolve(platform.as_ref(), &safety_guard, &disabled, &[local_plugin]);

    assert!(accepted.iter().any(|s| s.client_id == "agents"));
    assert!(!accepted.iter().any(|s| s.client_id == "claude-code"));

    let acme = accepted
        .iter()
        .find(|s| s.client_id == "acme-local")
        .expect("valid local plugin skillsRoot accepted");
    assert_eq!(acme.trust, InventoryTrustTier::LocalUnverified);
    assert!(!acme.allows_cleanup);

    assert_eq!(rejected.len(), 4);
    assert!(rejected
        .iter()
        .any(|r| r.reason_message.key == "inventory.source.rejected.invalidSkillsRootName"));
    assert!(rejected
        .iter()
        .any(|r| r.reason_message.key == "inventory.source.rejected.blockedFilename"));
    assert!(rejected
        .iter()
        .any(|r| r.reason_message.key == "inventory.source.rejected.unsafeRelativePath"));
    assert!(rejected
        .iter()
        .any(|r| r.reason_message.key == "inventory.source.rejected.extensionMismatch"));
}

#[test]
fn mcp_config_reader_parses_json_jsonc_toml_and_redacts_secrets() {
    let tmp = TempDirGuard::new("mcp-reader");
    let platform = make_sandbox(&tmp);
    let home = platform.home_directory();

    // 1. JSON with user + project wildcard scopes & secrets
    let json_path = home.join(".claude.json");
    fs::write(
        &json_path,
        r#"{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github", "--token", "ghp_secret12345", "--api-key=supersecret", "sk-1234567890abcdefghij123", "Bearer tok_xyz"],
      "env": { "GITHUB_TOKEN": "ghp_never_exposed", "NODE_ENV": "production" }
    },
    "remote-sse": {
      "type": "sse",
      "url": "https://alice:hunter2@mcp.example.com/v1/sse?api_key=leak&mode=fast",
      "headers": { "Authorization": "Bearer leak2" }
    },
    "bad-url": {
      "url": "https://has space/mcp?secret=1"
    }
  },
  "projects": {
    "/work/demo": {
      "mcpServers": {
        "local-db": {
          "command": ["uvx", "mcp-server-sqlite", "--disabled-flag"],
          "disabled": true
        }
      }
    }
  }
}"#,
    )
    .unwrap();

    let json_source = ResolvedInventorySource {
        source_id: "src-json".to_string(),
        client_id: "claude-code".to_string(),
        kind: InventorySourceKind::McpConfig,
        path: json_path.clone(),
        format: Some(McpConfigFormat::Json),
        servers: vec![
            "mcpServers".to_string(),
            "projects.*.mcpServers".to_string(),
        ],
        trust: InventoryTrustTier::BuiltIn,
        allows_cleanup: true,
    };

    let out = McpConfigReader::read(&json_source, platform.as_ref());
    assert_eq!(out.status, InventorySourceStatus::Ok);
    assert_eq!(out.servers.len(), 4);

    let github = out.servers.iter().find(|s| s.name == "github").unwrap();
    assert_eq!(github.transport, McpTransport::Stdio);
    assert_eq!(github.command.as_deref(), Some("npx"));
    assert_eq!(
        github.args,
        vec![
            "-y",
            "@modelcontextprotocol/server-github",
            "--token",
            "<redacted>",
            "--api-key=<redacted>",
            "<redacted>",
            "Bearer <redacted>",
        ]
    );
    assert_eq!(github.env_keys, vec!["GITHUB_TOKEN", "NODE_ENV"]);

    let sse = out.servers.iter().find(|s| s.name == "remote-sse").unwrap();
    assert_eq!(sse.transport, McpTransport::Sse);
    assert_eq!(
        sse.url.as_deref(),
        Some("https://<redacted>@mcp.example.com/v1/sse?api_key=<redacted>&mode=<redacted>")
    );
    assert_eq!(sse.header_keys, vec!["Authorization"]);

    let bad_url = out.servers.iter().find(|s| s.name == "bad-url").unwrap();
    assert_eq!(bad_url.url.as_deref(), Some("<redacted>"));
    assert_eq!(
        McpConfigReader::redact_url("https://example.com:99999/mcp?k=1"),
        "<redacted>"
    );
    assert_eq!(
        McpConfigReader::redact_url("https://example.com/mcp%ZZ?k=1"),
        "<redacted>"
    );

    let proj = out.servers.iter().find(|s| s.name == "local-db").unwrap();
    assert_eq!(proj.scope, "project");
    assert_eq!(proj.project_path.as_deref(), Some("/work/demo"));
    assert_eq!(proj.status_reason.as_deref(), Some("disabled"));

    // 2. JSONC with comments & trailing commas
    let jsonc_path = home.join(".opencode/mcp.jsonc");
    fs::create_dir_all(jsonc_path.parent().unwrap()).unwrap();
    fs::write(
        &jsonc_path,
        r#"{
  // line comment with "quotes"
  "mcp": {
    /* block comment */
    "fs": {
      "command": "node",
      "args": ["server.js",],
    },
  },
}"#,
    )
    .unwrap();
    let jsonc_source = ResolvedInventorySource {
        source_id: "src-jsonc".to_string(),
        client_id: "opencode".to_string(),
        kind: InventorySourceKind::McpConfig,
        path: jsonc_path,
        format: Some(McpConfigFormat::Jsonc),
        servers: vec!["mcp".to_string()],
        trust: InventoryTrustTier::BuiltIn,
        allows_cleanup: true,
    };
    let jsonc_out = McpConfigReader::read(&jsonc_source, platform.as_ref());
    assert_eq!(jsonc_out.status, InventorySourceStatus::Ok);
    assert_eq!(jsonc_out.servers.len(), 1);
    assert_eq!(jsonc_out.servers[0].args, vec!["server.js"]);

    // 3. TOML with CRLF, quoted table name, subtables, multiline array
    let toml_path = home.join(".codex/config.toml");
    fs::create_dir_all(toml_path.parent().unwrap()).unwrap();
    fs::write(
        &toml_path,
        "[mcp_servers.\"my.srv\"]\r\ncommand = \"npx\"\r\nargs = [\r\n  \"-y\",\r\n  \"@scope/pkg\",\r\n]\r\n\r\n[mcp_servers.\"my.srv\".env]\r\nAPI_KEY = \"super-secret\"\r\n",
    )
    .unwrap();
    let toml_source = ResolvedInventorySource {
        source_id: "src-toml".to_string(),
        client_id: "codex".to_string(),
        kind: InventorySourceKind::McpConfig,
        path: toml_path,
        format: Some(McpConfigFormat::Toml),
        servers: vec!["mcp_servers".to_string()],
        trust: InventoryTrustTier::BuiltIn,
        allows_cleanup: true,
    };
    let toml_out = McpConfigReader::read(&toml_source, platform.as_ref());
    assert_eq!(toml_out.status, InventorySourceStatus::Ok);
    assert_eq!(toml_out.servers.len(), 1);
    assert_eq!(toml_out.servers[0].name, "my.srv");
    assert_eq!(toml_out.servers[0].args, vec!["-y", "@scope/pkg"]);
    assert_eq!(toml_out.servers[0].env_keys, vec!["API_KEY"]);
}

#[test]
fn mcp_health_evaluator_and_skill_dependency_checker_classify_probes_and_caches() {
    let tmp = TempDirGuard::new("health");
    let platform = make_sandbox(&tmp);
    let home = platform.home_directory();

    // Populate npx cache for `@scope/cached-pkg`
    fs::create_dir_all(home.join(".npm/_npx/abc123/node_modules/@scope/cached-pkg")).unwrap();
    // Populate uvx cache
    fs::create_dir_all(home.join(".cache/uv/archive-v0/item")).unwrap();
    // Create an existing absolute binary
    let abs_bin = home.join("bin/my-mcp");
    fs::create_dir_all(abs_bin.parent().unwrap()).unwrap();
    fs::write(&abs_bin, b"#!/bin/sh\n").unwrap();

    let cfg_path = home.join("mcp.json");
    fs::write(
        &cfg_path,
        format!(
            r#"{{
  "mcpServers": {{
    "npx-cached": {{ "command": "npx", "args": ["-y", "@scope/cached-pkg@1.2.3"] }},
    "npx-miss": {{ "command": "npx", "args": ["-y", "uncached-pkg"] }},
    "uvx-ready": {{ "command": "uvx", "args": ["some-tool"] }},
    "bunx-cold": {{ "command": "bunx", "args": ["some-tool"] }},
    "missing-cmd": {{ "command": "definitely-not-installed" }},
    "abs-ok": {{ "command": "{}" }},
    "abs-missing": {{ "command": "{}" }},
    "remote": {{ "url": "https://example.com/mcp" }}
  }}
}}"#,
            PlatformPath::file_system_path(&abs_bin).replace('\\', "\\\\"),
            PlatformPath::file_system_path(&home.join("bin/nope")).replace('\\', "\\\\"),
        ),
    )
    .unwrap();

    let src = ResolvedInventorySource {
        source_id: "src-health".to_string(),
        client_id: "cursor".to_string(),
        kind: InventorySourceKind::McpConfig,
        path: cfg_path,
        format: Some(McpConfigFormat::Json),
        servers: vec!["mcpServers".to_string()],
        trust: InventoryTrustTier::BuiltIn,
        allows_cleanup: true,
    };
    let parsed = McpConfigReader::read(&src, platform.as_ref());

    let launcher: Arc<dyn ProcessLaunching> = Arc::new(StubLauncher {
        found_commands: ["npx", "uvx", "bunx", "git"]
            .into_iter()
            .map(String::from)
            .collect(),
        unavailable_commands: ["timeout-bin"].into_iter().map(String::from).collect(),
    });

    let evaluated = McpHealthEvaluator::evaluate(
        &parsed.servers,
        &platform,
        &launcher,
        Duration::from_secs(5),
    );
    let by_name = |n: &str| evaluated.iter().find(|s| s.name == n).unwrap();

    assert_eq!(by_name("npx-cached").status, McpHealthStatus::Ok);
    assert_eq!(
        by_name("npx-cached").status_reason.as_deref(),
        Some("packageCached")
    );
    assert_eq!(by_name("npx-miss").status, McpHealthStatus::Warn);
    assert_eq!(
        by_name("npx-miss").status_reason.as_deref(),
        Some("packageNotCached")
    );
    assert_eq!(by_name("uvx-ready").status, McpHealthStatus::Ok);
    assert_eq!(
        by_name("uvx-ready").status_reason.as_deref(),
        Some("launcherCacheReady")
    );
    assert_eq!(by_name("bunx-cold").status, McpHealthStatus::Warn);
    assert_eq!(
        by_name("bunx-cold").status_reason.as_deref(),
        Some("launcherCacheOnly")
    );
    assert_eq!(by_name("missing-cmd").status, McpHealthStatus::Broken);
    assert_eq!(
        by_name("missing-cmd").status_reason.as_deref(),
        Some("commandNotFound")
    );
    assert_eq!(by_name("abs-ok").status, McpHealthStatus::Ok);
    assert_eq!(by_name("abs-missing").status, McpHealthStatus::Broken);
    assert_eq!(
        by_name("abs-missing").status_reason.as_deref(),
        Some("commandPathMissing")
    );
    assert_eq!(by_name("remote").status, McpHealthStatus::Unknown);
    assert_eq!(
        by_name("remote").status_reason.as_deref(),
        Some("remoteTransport")
    );

    // SkillDependencyChecker: frontmatter `metadata.requires.bins`
    let skills_root = home.join(".agents/skills");
    let sk = skills_root.join("dep-skill");
    fs::create_dir_all(&sk).unwrap();
    fs::write(
        sk.join("SKILL.md"),
        "---\nname: dep-skill\ndescription: Checks deps\nversion: 1.0\nmetadata:\n  requires:\n    bins: [git, missing-cli, timeout-bin, /bad/path]\n---\nBody\n",
    )
    .unwrap();
    let root_src = ResolvedInventorySource {
        source_id: "src-agents".to_string(),
        client_id: "agents".to_string(),
        kind: InventorySourceKind::SkillsRoot,
        path: skills_root,
        format: None,
        servers: Vec::new(),
        trust: InventoryTrustTier::BuiltIn,
        allows_cleanup: true,
    };
    let scan = SkillInventoryScanner::scan(&[root_src], &platform, None, &|| false);
    let checked = SkillDependencyChecker::check(
        &scan.entities,
        &scan.requires_bins_by_entry_id,
        &platform,
        &launcher,
        Duration::from_secs(5),
    );
    assert_eq!(checked.len(), 1);
    assert_eq!(checked[0].deps_missing, vec!["missing-cli"]);
    assert_eq!(checked[0].deps_unknown, vec!["timeout-bin"]);
}

#[test]
fn skill_dedupe_planner_and_inventory_cleaner_enforce_safety_premises_and_trash_cleanly() {
    let tmp = TempDirGuard::new("dedupe-cleaner");
    let platform = make_sandbox(&tmp);
    let home = platform.home_directory();

    let agents_root = home.join(".agents/skills");
    let claude_root = home.join(".claude/skills");
    let cursor_root = home.join(".cursor/skills");
    fs::create_dir_all(&agents_root).unwrap();
    fs::create_dir_all(&claude_root).unwrap();
    fs::create_dir_all(&cursor_root).unwrap();

    // Identical duplicate skill "helper" in agents (kept) and claude (removable)
    let skill_md = "---\nname: helper\ndescription: Shared helper\n---\nHello world!\n";
    let helper_agents = agents_root.join("helper");
    let helper_claude = claude_root.join("helper");
    fs::create_dir_all(&helper_agents).unwrap();
    fs::create_dir_all(&helper_claude).unwrap();
    fs::write(helper_agents.join("SKILL.md"), skill_md).unwrap();
    fs::write(helper_claude.join("SKILL.md"), skill_md).unwrap();

    // Duplicate copy with `.env` inside -> precheck_soft_protection skips it!
    let secret_agents = agents_root.join("with-secret");
    let secret_claude = claude_root.join("with-secret");
    fs::create_dir_all(&secret_agents).unwrap();
    fs::create_dir_all(&secret_claude).unwrap();
    fs::write(secret_agents.join("SKILL.md"), "---\nname: with-secret\n---\n").unwrap();
    fs::write(secret_agents.join(".env"), "SECRET=1").unwrap();
    fs::write(secret_claude.join("SKILL.md"), "---\nname: with-secret\n---\n").unwrap();
    fs::write(secret_claude.join(".env"), "SECRET=1").unwrap();

    // Name collision (same name, different content) -> never removable!
    let col_a = agents_root.join("collide");
    let col_b = claude_root.join("collide");
    fs::create_dir_all(&col_a).unwrap();
    fs::create_dir_all(&col_b).unwrap();
    fs::write(col_a.join("SKILL.md"), "---\nname: collide\n---\nA").unwrap();
    fs::write(col_b.join("SKILL.md"), "---\nname: collide\n---\nB").unwrap();

    // Lock-managed skill in `.agents/skills` + duplicate in `.claude/skills`
    fs::write(
        home.join(".agents/.skill-lock.json"),
        r#"{"skills":{"helper":{}}}"#,
    )
    .unwrap();

    // Dangling symlink in cursor skills (Unix only)
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(home.join("does-not-exist"), cursor_root.join("broken-link"))
            .unwrap();
    }

    let sources = vec![
        ResolvedInventorySource {
            source_id: "src-agents".to_string(),
            client_id: "agents".to_string(),
            kind: InventorySourceKind::SkillsRoot,
            path: agents_root.clone(),
            format: None,
            servers: Vec::new(),
            trust: InventoryTrustTier::BuiltIn,
            allows_cleanup: true,
        },
        ResolvedInventorySource {
            source_id: "src-claude".to_string(),
            client_id: "claude-code".to_string(),
            kind: InventorySourceKind::SkillsRoot,
            path: claude_root.clone(),
            format: None,
            servers: Vec::new(),
            trust: InventoryTrustTier::BuiltIn,
            allows_cleanup: true,
        },
        ResolvedInventorySource {
            source_id: "src-cursor".to_string(),
            client_id: "cursor".to_string(),
            kind: InventorySourceKind::SkillsRoot,
            path: cursor_root.clone(),
            format: None,
            servers: Vec::new(),
            trust: InventoryTrustTier::BuiltIn,
            allows_cleanup: true,
        },
    ];

    let scan = SkillInventoryScanner::scan(&sources, &platform, None, &|| false);
    let snapshot = SkillDedupePlanner::plan(
        &scan,
        &sources,
        platform.platform(),
        SkillKeepRule::KeepAgents,
        Vec::new(),
        1,
        FileTimestamp::now(),
        Vec::new(),
    );

    // `helper` group keeps agents copy (which is also managedByLock) and marks claude copy removable
    let helper_group = snapshot
        .skill_groups
        .iter()
        .find(|g| g.name == "helper")
        .unwrap();
    assert_eq!(helper_group.kind, SkillDedupeGroupKind::DuplicateCopies);
    assert_eq!(helper_group.removable_entity_ids.len(), 1);
    let claude_helper_id = helper_group.removable_entity_ids[0].clone();

    let agents_helper = snapshot
        .skill_entities
        .iter()
        .find(|e| e.client_id == "agents" && e.name == "helper")
        .unwrap();
    assert!(agents_helper.managed_by_lock);
    assert!(!agents_helper.removable);

    let collide_group = snapshot
        .skill_groups
        .iter()
        .find(|g| g.name == "collide")
        .unwrap();
    assert_eq!(collide_group.kind, SkillDedupeGroupKind::NameCollision);
    assert!(collide_group.removable_entity_ids.is_empty());

    let secret_group = snapshot
        .skill_groups
        .iter()
        .find(|g| g.name == "with-secret")
        .unwrap();
    let claude_secret_id = secret_group.removable_entity_ids[0].clone();

    let base_guard = SafetyGuard::new(Arc::clone(&platform), None, HashSet::new());
    let inventory_guard = base_guard.with_skill_mount_roots(SafetyGuard::skill_mount_root_keys(
        &sources,
        platform.as_ref(),
    ));
    let trash_cleaner = Arc::new(TrashCleaner::new(
        inventory_guard.clone(),
        Some(Arc::new(PlatformTrashPerformer::new(Arc::clone(&platform)))),
    ));
    let cleaner = InventoryCleaner::new(Arc::clone(&platform), inventory_guard, trash_cleaner, None);

    // Trying to preview a non-removable kept entity fails with InvalidEntryIDs
    assert!(matches!(
        cleaner.preview(&[agents_helper.entry_id.clone()], &snapshot, &sources),
        Err(InventoryCleanerError::InvalidEntryIDs(_))
    ));

    // Preview claude helper + claude secret (+ dangling mount on Unix)
    #[allow(unused_mut)]
    let mut ids_to_preview = vec![claude_helper_id.clone(), claude_secret_id.clone()];
    #[cfg(unix)]
    {
        let dangling = snapshot
            .unlinked_mounts
            .iter()
            .find(|m| m.kind == aicleaner_core::inventory::UnlinkedMountKind::Dangling)
            .expect("dangling symlink");
        assert!(dangling.removable);
        ids_to_preview.push(dangling.entry_id.clone());
    }

    let prepared = cleaner
        .preview(&ids_to_preview, &snapshot, &sources)
        .unwrap();
    // `with-secret` is skipped by precheck_soft_protection because of `.env`
    assert_eq!(prepared.plan.skipped.len(), 1);
    assert_eq!(prepared.plan.skipped[0].entry_id, claude_secret_id);
    assert!(prepared
        .plan
        .removals
        .iter()
        .any(|r| r.entry_id == claude_helper_id && r.kind == PlannedRemovalKind::DuplicateCopy));

    // A2 premise check: mutate kept copy -> PremiseFailed (nothing trashed!)
    fs::write(helper_agents.join("SKILL.md"), "mutated kept copy").unwrap();
    let premise_err = cleaner.execute(&prepared, &snapshot, &sources);
    assert!(matches!(
        premise_err,
        Err(InventoryCleanerError::PremiseFailed { .. })
    ));
    assert!(helper_claude.exists());

    // Restore kept copy -> execute succeeds!
    fs::write(helper_agents.join("SKILL.md"), skill_md).unwrap();
    let result = cleaner.execute(&prepared, &snapshot, &sources).unwrap();
    assert!(!helper_claude.exists());
    assert!(helper_agents.exists());
    assert!(secret_claude.exists());
    assert_eq!(result.freed_bytes, skill_md.len() as i64);

    #[cfg(unix)]
    {
        assert!(platform.identity(&cursor_root.join("broken-link")).is_err());
        assert_eq!(result.trashed_items.len(), 2);
    }
}

#[test]
fn command_probe_enforces_hard_budget_and_url_redactor_fails_closed() {
    use aicleaner_core::inventory::CommandProbe;
    use std::time::Instant;

    struct SlowLauncher;
    impl ProcessLaunching for SlowLauncher {
        fn run(
            &self,
            _executable: &Path,
            _arguments: &[String],
            _environment: &BTreeMap<String, String>,
            _timeout: Duration,
            _max_output_bytes: usize,
        ) -> Option<ProcessRunResult> {
            std::thread::sleep(Duration::from_secs(2));
            Some(ProcessRunResult {
                exit_code: 0,
                standard_output: "/usr/local/bin/tool\n".to_string(),
                standard_error: String::new(),
                timed_out: false,
            })
        }
    }

    let tmp = TempDirGuard::new("probe-budget");
    let platform: Arc<dyn PlatformAdapter> = Arc::new(SandboxPlatformAdapter::new(tmp.root.clone()));
    let launcher: Arc<dyn ProcessLaunching> = Arc::new(SlowLauncher);
    let commands: HashSet<String> = ["slow-cmd-a".to_string(), "slow-cmd-b".to_string()]
        .into_iter()
        .collect();
    let started = Instant::now();
    let results = CommandProbe::probe_all(
        &commands,
        &platform,
        &launcher,
        Duration::from_millis(80),
    );
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(800),
        "probe_all should return promptly after budget instead of waiting 2s, took {:?}",
        elapsed
    );
    assert!(
        results.is_empty(),
        "timed-out probes exceeding budget should be omitted so callers classify them as probeBudgetExceeded"
    );

    // URL redaction hardening (#28)
    assert_eq!(
        McpConfigReader::redact_url("https://api.example.com:99999/mcp"),
        "<redacted>"
    );
    assert_eq!(
        McpConfigReader::redact_url("https://api.example.com/path%ZZbad"),
        "<redacted>"
    );
    assert_eq!(
        McpConfigReader::redact_url("https://api.example.com/has space"),
        "<redacted>"
    );
    assert_eq!(
        McpConfigReader::redact_url("https://user:secret@api.example.com:8443/v1/mcp?token=abc#frag"),
        "https://<redacted>@api.example.com:8443/v1/mcp?token=<redacted>#frag"
    );
}

#[test]
fn windows_mcp_health_launchers_caches_and_bom_parsing() {
    assert_eq!(
        McpHealthEvaluator::launcher_kind(Some("npx.cmd")),
        McpLauncherKind::Npx
    );
    assert_eq!(
        McpHealthEvaluator::launcher_kind(Some(r"C:\Users\dev\.local\bin\uvx.exe")),
        McpLauncherKind::Uvx
    );
    assert_eq!(
        McpHealthEvaluator::launcher_kind(Some("bunx.EXE")),
        McpLauncherKind::Bunx
    );
    assert_eq!(
        McpHealthEvaluator::launcher_kind(Some("node.exe")),
        McpLauncherKind::Runtime
    );

    // UTF-8 BOM in MCP JSON config must parse cleanly (common on Windows)
    let tmp = TempDirGuard::new("win-mcp-bom");
    let home = tmp.root.join("home");
    fs::create_dir_all(&home).unwrap();
    let cfg_path = home.join("mcp.json");
    let bom_json = "\u{FEFF}{\"mcpServers\":{\"demo\":{\"command\":\"cmd\",\"args\":[\"/c\",\"npx\",\"-y\",\"@demo/server\"]}}}";
    fs::write(&cfg_path, bom_json.as_bytes()).unwrap();

    let platform: Arc<dyn PlatformAdapter> = Arc::new(
        SandboxPlatformAdapter::new(home.clone()).with_platform(PlatformKind::Windows),
    );
    let source = ResolvedInventorySource {
        source_id: "cursor:mcp:0".to_string(),
        client_id: "cursor".to_string(),
        kind: InventorySourceKind::McpConfig,
        path: cfg_path,
        format: Some(McpConfigFormat::Json),
        servers: vec!["mcpServers".to_string()],
        trust: InventoryTrustTier::BuiltIn,
        allows_cleanup: true,
    };
    let read = McpConfigReader::read(&source, platform.as_ref());
    assert_eq!(read.status, InventorySourceStatus::Ok);
    assert_eq!(read.servers.len(), 1);

    // Seed Windows default npm-cache\_npx\@demo\server and verify `cmd /c npx -y @demo/server` detects cache!
    let npx_pkg = home.join("AppData/Local/npm-cache/_npx/abc123/node_modules/@demo/server");
    fs::create_dir_all(&npx_pkg).unwrap();
    let launcher: Arc<dyn ProcessLaunching> = Arc::new(StubLauncher {
        found_commands: HashSet::from(["npx".to_string()]),
        unavailable_commands: HashSet::new(),
    });
    let evaluated = McpHealthEvaluator::evaluate(
        &read.servers,
        &platform,
        &launcher,
        Duration::from_secs(2),
    );
    assert_eq!(evaluated[0].status, McpHealthStatus::Ok);
    assert_eq!(evaluated[0].status_reason.as_deref(), Some("packageCached"));

    // Seed Windows default AppData\Local\uv\cache\archive-v0 and verify uvx.exe cache detection
    let uv_cache = home.join("AppData/Local/uv/cache/archive-v0/entry1");
    fs::create_dir_all(&uv_cache).unwrap();
    assert!(McpHealthEvaluator::weak_cache_non_empty(
        McpLauncherKind::Uvx,
        &home,
        platform.as_ref()
    ));
}
