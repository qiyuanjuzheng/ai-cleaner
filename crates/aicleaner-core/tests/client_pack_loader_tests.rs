use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use aicleaner_core::models::{CleanupRecommendation, InventorySourceKind, ScanCategory};
use aicleaner_core::platform::SandboxPlatformAdapter;
use aicleaner_core::plugins::ClientPackLoader;
use aicleaner_core::rules::BuiltInClientRules;
use aicleaner_core::safety::SafetyGuard;
use aicleaner_core::storage::{
    ClientPackStore, PluginKind, PluginLoadStatus, PluginStateFile, PluginStateRecord,
    PluginTrustTier,
};
use aicleaner_core::uninstall::{is_valid_package_name, InstallRuleCatalog, UninstallTier};
use aicleaner_core::utilities::{encode_base64, generate_uuid_v4, sha256_hex};

/// Minimal valid 1x1 transparent PNG bytes.
const MINIMAL_VALID_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

struct TestHarness {
    root: PathBuf,
    platform: Arc<SandboxPlatformAdapter>,
    safety_guard: SafetyGuard,
    store: ClientPackStore,
}

impl TestHarness {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("aicleaner-cpl-test-{}", generate_uuid_v4()));
        let home = root.join("home");
        let user_data = root.join("UserData");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&user_data).unwrap();
        let mut sandbox = SandboxPlatformAdapter::new(home);
        sandbox.custom_user_data_directory = Some(user_data);
        let platform = Arc::new(sandbox);
        let safety_guard = SafetyGuard::new(platform.clone(), None, HashSet::new());
        let store = ClientPackStore::new(platform.clone(), None);
        Self {
            root,
            platform,
            safety_guard,
            store,
        }
    }

    fn loader(&self, core_version: Option<&str>) -> ClientPackLoader {
        ClientPackLoader::new(
            self.platform.clone(),
            Some(self.safety_guard.clone()),
            Some(self.store.clone()),
            core_version.map(ToString::to_string),
        )
    }

    fn install_pack(
        &self,
        dir_name: &str,
        manifest_json: &str,
        logo_png: Option<&[u8]>,
        en_json: Option<&str>,
    ) -> (PathBuf, Vec<u8>) {
        let pack_dir = self.store.installed_root().join(dir_name);
        std::fs::create_dir_all(&pack_dir).unwrap();
        let data = manifest_json.as_bytes().to_vec();
        std::fs::write(pack_dir.join("manifest.json"), &data).unwrap();
        if let Some(png) = logo_png {
            std::fs::write(pack_dir.join("logo.png"), png).unwrap();
        }
        if let Some(en) = en_json {
            let i18n = pack_dir.join("i18n");
            std::fs::create_dir_all(&i18n).unwrap();
            std::fs::write(i18n.join("en.json"), en).unwrap();
        }
        (pack_dir, data)
    }

    fn save_plugin_state(&self, id: &str, record: PluginStateRecord) {
        let mut plugins = BTreeMap::new();
        plugins.insert(id.to_string(), record);
        self.store
            .save_state(&PluginStateFile {
                schema_version: 1,
                plugins,
            })
            .unwrap();
    }
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn full_client_manifest(id: &str, description: &str, min_core_version: &str) -> String {
    format!(
        r##"{{
  "schemaVersion": "1.0",
  "id": "{id}",
  "kind": "client",
  "version": "1.2.0",
  "minCoreVersion": "{min_core_version}",
  "name": "Acme AI",
  "author": "acme-dev",
  "homepage": "https://acme.ai",
  "description": "{description}",
  "protectedSummary": "已锁定保护 Acme 登录凭据与核心配置",
  "symbolName": "sparkles",
  "accentColor": "#5B6CFF",
  "inventory": {{
    "macos": [
      {{ "kind": "skillsRoot", "path": "{{home}}/.acme-ai/skills" }},
      {{ "kind": "mcpConfig", "path": "{{home}}/.acme-ai/mcp.json", "format": "json", "servers": ["mcpServers"] }}
    ],
    "windows": [
      {{ "kind": "skillsRoot", "path": "{{home}}/.acme-ai/skills" }}
    ],
    "linux": [
      {{ "kind": "skillsRoot", "path": "{{home}}/.acme-ai/skills" }}
    ]
  }},
  "platforms": {{
    "macos": {{
      "rules": [
        {{
          "id": "{id}-sessions",
          "displayName": "聊天会话",
          "path": "{{home}}/.acme-ai/sessions",
          "category": "sessions",
          "mode": "children",
          "explanation": "本地会话记录。"
        }},
        {{
          "use": "electronCache",
          "with": {{
            "prefix": "{id}-desktop",
            "root": "{{appSupport}}/AcmeAI",
            "includeCachedData": true
          }}
        }}
      ],
      "uninstall": {{
        "apps": [
          {{
            "id": "{id}-app",
            "displayName": "Acme AI",
            "paths": ["{{applications}}/AcmeAI.app"],
            "bundleId": "ai.acme.desktop",
            "processNames": ["AcmeAI"]
          }}
        ],
        "packages": [
          {{
            "id": "{id}-npm",
            "displayName": "Acme CLI (npm)",
            "manager": "npm",
            "name": "@acme/cli",
            "processNames": ["acme"]
          }}
        ],
        "residues": [
          {{
            "id": "{id}-support",
            "displayName": "应用支持目录",
            "path": "{{appSupport}}/AcmeAI"
          }}
        ],
        "dataRoots": [
          {{
            "id": "{id}-home",
            "displayName": "Acme 配置与凭据",
            "path": "{{home}}/.acme-ai",
            "tier": "credentials"
          }}
        ]
      }}
    }},
    "windows": {{
      "rules": [
        {{
          "id": "{id}-sessions",
          "displayName": "聊天会话",
          "path": "{{home}}/.acme-ai/sessions",
          "category": "sessions",
          "mode": "children",
          "explanation": "本地会话记录。"
        }},
        {{
          "use": "electronCache",
          "with": {{
            "prefix": "{id}-desktop",
            "root": "{{appData}}/AcmeAI",
            "includeCachedData": true
          }}
        }}
      ],
      "uninstall": {{
        "binaries": [
          {{
            "id": "{id}-bin",
            "displayName": "Acme CLI",
            "paths": ["{{localAppData}}/AcmeAI/acme.exe"],
            "processNames": ["acme.exe"]
          }}
        ],
        "packages": [
          {{
            "id": "{id}-npm",
            "displayName": "Acme CLI (npm)",
            "manager": "npm",
            "name": "@acme/cli",
            "processNames": ["acme"]
          }}
        ],
        "dataRoots": [
          {{
            "id": "{id}-home",
            "displayName": "Acme 配置与凭据",
            "path": "{{home}}/.acme-ai",
            "tier": "credentials"
          }}
        ]
      }}
    }},
    "linux": {{
      "rules": [
        {{
          "id": "{id}-sessions",
          "displayName": "聊天会话",
          "path": "{{home}}/.acme-ai/sessions",
          "category": "sessions",
          "mode": "children",
          "explanation": "本地会话记录。"
        }},
        {{
          "use": "electronCache",
          "with": {{
            "prefix": "{id}-desktop",
            "root": "{{xdgConfig}}/AcmeAI",
            "includeCachedData": true
          }}
        }}
      ],
      "uninstall": {{
        "binaries": [
          {{
            "id": "{id}-bin",
            "displayName": "Acme CLI",
            "paths": ["{{home}}/.local/bin/acme"],
            "processNames": ["acme"]
          }}
        ],
        "packages": [
          {{
            "id": "{id}-npm",
            "displayName": "Acme CLI (npm)",
            "manager": "npm",
            "name": "@acme/cli",
            "processNames": ["acme"]
          }}
        ],
        "dataRoots": [
          {{
            "id": "{id}-home",
            "displayName": "Acme 配置与凭据",
            "path": "{{home}}/.acme-ai",
            "tier": "credentials"
          }}
        ]
      }}
    }}
  }}
}}"##
    )
}

#[test]
fn install_rule_catalog_loads_built_in_specs_and_validates_package_names() {
    let h = TestHarness::new();
    let specs = InstallRuleCatalog::specs(h.platform.as_ref());
    assert!(specs.contains_key("claude-code"));
    assert!(specs.contains_key("codex"));
    let claude = &specs["claude-code"];
    assert!(!claude.packages.is_empty());
    assert!(!claude.data_roots.is_empty());

    assert!(is_valid_package_name("@acme/cli"));
    assert!(is_valid_package_name("aider-chat"));
    assert!(is_valid_package_name("pkg_1.2"));
    assert!(!is_valid_package_name(""));
    assert!(!is_valid_package_name("@scope"));
    assert!(!is_valid_package_name("a/b"));
    assert!(!is_valid_package_name("@a/b/c"));
    assert!(!is_valid_package_name("foo..bar"));
    assert!(!is_valid_package_name("FooBar"));
}

#[test]
fn loads_official_client_pack_with_electron_template_uninstall_logo_locales_and_inventory() {
    let h = TestHarness::new();
    let en_bundle = r#"{
  "name": "Acme AI",
  "description": "Sessions and caches for Acme AI",
  "protectedSummary": "Protected: Acme credentials and core config",
  "rules": {
    "acme-ai-sessions": {
      "displayName": "Chat Sessions",
      "explanation": "Local chat session history."
    }
  },
  "installEntries": {
    "acme-ai-npm": "Acme CLI (npm)"
  }
}"#;
    let (_, manifest_data) = h.install_pack(
        "acme-ai",
        &full_client_manifest("acme-ai", "Acme AI 客户端会话与缓存", "2.0.0"),
        Some(MINIMAL_VALID_PNG),
        Some(en_bundle),
    );
    h.save_plugin_state(
        "acme-ai",
        PluginStateRecord {
            enabled: true,
            trust_tier: PluginTrustTier::OfficialRegistry,
            manifest_sha256: Some(sha256_hex(&manifest_data)),
            installed_at: Some("2026-12-01T00:00:00Z".to_string()),
        },
    );

    let base_profiles = BuiltInClientRules::profiles_for(h.platform.as_ref(), Some(&h.safety_guard));
    let base_specs = InstallRuleCatalog::specs(h.platform.as_ref());
    let result = h.loader(None).load_and_merge(&base_profiles, &base_specs);

    assert_eq!(result.snapshots.len(), 1);
    let snap = &result.snapshots[0];
    assert_eq!(snap.id, "acme-ai");
    assert_eq!(snap.kind, PluginKind::Client);
    assert_eq!(snap.status, PluginLoadStatus::Active);
    assert_eq!(snap.trust_tier, PluginTrustTier::OfficialRegistry);
    assert!(!snap.tampered);
    assert!(snap.has_uninstall);
    assert!(snap.uninstall_active);
    assert!(snap.dropped_rules.is_empty());
    assert_eq!(snap.rule_count, 13);
    assert_eq!(
        snap.logo_data_url.as_deref(),
        Some(format!("data:image/png;base64,{}", encode_base64(MINIMAL_VALID_PNG)).as_str())
    );
    assert_eq!(
        snap.locales["en"].description.as_deref(),
        Some("Sessions and caches for Acme AI")
    );
    assert_eq!(
        snap.locales["en"].install_entries.get("acme-ai-npm").map(String::as_str),
        Some("Acme CLI (npm)")
    );
    assert!(!snap.inventory_sources.is_empty());
    assert_eq!(snap.inventory_sources[0].kind, InventorySourceKind::SkillsRoot);
    assert!(result.plugin_inventory_sources.contains_key("acme-ai"));

    let merged = result
        .merged_profiles
        .iter()
        .find(|p| p.id == "acme-ai")
        .expect("merged acme-ai profile");
    assert_eq!(merged.rules.len(), 13);
    let spec = result
        .merged_install_specs
        .get("acme-ai")
        .expect("official install spec");
    assert_eq!(spec.packages.len(), 1);
    assert_eq!(spec.packages[0].name, "@acme/cli");
    assert_eq!(spec.data_roots[0].tier, UninstallTier::Credentials);
}

#[test]
fn tampered_official_manifest_downgrades_to_local_unverified_and_strips_uninstall() {
    let h = TestHarness::new();
    let (pack_dir, original_data) = h.install_pack(
        "acme-ai",
        &full_client_manifest("acme-ai", "原始描述", "2.0.0"),
        None,
        None,
    );
    h.save_plugin_state(
        "acme-ai",
        PluginStateRecord {
            enabled: true,
            trust_tier: PluginTrustTier::OfficialRegistry,
            manifest_sha256: Some(sha256_hex(&original_data)),
            installed_at: Some("2026-12-01T00:00:00Z".to_string()),
        },
    );

    // Tamper with manifest.json on disk after installation.
    std::fs::write(
        pack_dir.join("manifest.json"),
        full_client_manifest("acme-ai", "篡改后的描述", "2.0.0"),
    )
    .unwrap();

    let base_profiles = BuiltInClientRules::profiles_for(h.platform.as_ref(), Some(&h.safety_guard));
    let base_specs = InstallRuleCatalog::specs(h.platform.as_ref());
    let result = h.loader(None).load_and_merge(&base_profiles, &base_specs);

    let snap = &result.snapshots[0];
    assert_eq!(snap.status, PluginLoadStatus::Active);
    assert_eq!(snap.trust_tier, PluginTrustTier::LocalUnverified);
    assert!(snap.tampered);
    assert!(snap.has_uninstall);
    assert!(!snap.uninstall_active);
    assert!(!result.merged_install_specs.contains_key("acme-ai"));
}

#[test]
fn disabled_pack_skips_merge_and_core_version_check() {
    let h = TestHarness::new();
    h.install_pack(
        "future-ai",
        &full_client_manifest("future-ai", "Future AI", "99.0.0"),
        None,
        None,
    );
    h.save_plugin_state(
        "future-ai",
        PluginStateRecord {
            enabled: false,
            trust_tier: PluginTrustTier::LocalUnverified,
            manifest_sha256: None,
            installed_at: None,
        },
    );

    let base_profiles = BuiltInClientRules::profiles_for(h.platform.as_ref(), Some(&h.safety_guard));
    let base_specs = InstallRuleCatalog::specs(h.platform.as_ref());
    let result = h.loader(Some("2.0.0")).load_and_merge(&base_profiles, &base_specs);

    let snap = &result.snapshots[0];
    assert_eq!(snap.status, PluginLoadStatus::Disabled);
    assert!(!snap.enabled);
    assert_eq!(result.merged_profiles.len(), base_profiles.len());
}

#[test]
fn dev_build_rejects_equal_min_core_version_and_accepts_older() {
    let h = TestHarness::new();
    h.install_pack(
        "acme-ai",
        &full_client_manifest("acme-ai", "Acme AI", "2.1.0"),
        None,
        None,
    );
    let base_profiles = BuiltInClientRules::profiles_for(h.platform.as_ref(), Some(&h.safety_guard));
    let base_specs = InstallRuleCatalog::specs(h.platform.as_ref());

    let blocked = h.loader(Some("2.1.0-dev.3")).load_and_merge(&base_profiles, &base_specs);
    assert_eq!(blocked.snapshots[0].status, PluginLoadStatus::Error);
    assert_eq!(
        blocked.snapshots[0]
            .error_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("plugin.error.coreVersionTooOld")
    );

    let allowed = h.loader(Some("2.1.0")).load_and_merge(&base_profiles, &base_specs);
    assert_eq!(allowed.snapshots[0].status, PluginLoadStatus::Active);
}

#[test]
fn extension_pack_appends_rules_drops_collisions_and_rejects_uninstall() {
    let h = TestHarness::new();
    let base_profiles = BuiltInClientRules::profiles_for(h.platform.as_ref(), Some(&h.safety_guard));
    let base_specs = InstallRuleCatalog::specs(h.platform.as_ref());
    let claude_existing_rule_id = base_profiles
        .iter()
        .find(|p| p.id == "claude-code")
        .unwrap()
        .rules[0]
        .id
        .clone();
    let initial_claude_rule_count = base_profiles
        .iter()
        .find(|p| p.id == "claude-code")
        .unwrap()
        .rules
        .len();

    let ext_manifest = format!(
        r#"{{
  "schemaVersion": "1.0",
  "id": "claude-extra",
  "kind": "extension",
  "extendsClientId": "claude-code",
  "version": "1.0.0",
  "minCoreVersion": "2.0.0",
  "name": "Claude Extra",
  "description": "Append extra cache rule",
  "tempSignatures": [{{ "prefix": "claude-extra-" }}],
  "repoWorktreePaths": [".claude-extra/worktrees"],
  "platforms": {{
    "macos": {{ "rules": [
      {{ "id": "{claude_existing_rule_id}", "displayName": "Collision", "path": "{{home}}/.claude/extra-colliding", "category": "cache", "mode": "directory", "explanation": "collides" }},
      {{ "id": "claude-extra-cache", "displayName": "Extra Cache", "path": "{{home}}/.claude/extra-cache", "category": "cache", "mode": "directory", "explanation": "valid extra" }}
    ] }},
    "windows": {{ "rules": [
      {{ "id": "{claude_existing_rule_id}", "displayName": "Collision", "path": "{{home}}/.claude/extra-colliding", "category": "cache", "mode": "directory", "explanation": "collides" }},
      {{ "id": "claude-extra-cache", "displayName": "Extra Cache", "path": "{{home}}/.claude/extra-cache", "category": "cache", "mode": "directory", "explanation": "valid extra" }}
    ] }},
    "linux": {{ "rules": [
      {{ "id": "{claude_existing_rule_id}", "displayName": "Collision", "path": "{{home}}/.claude/extra-colliding", "category": "cache", "mode": "directory", "explanation": "collides" }},
      {{ "id": "claude-extra-cache", "displayName": "Extra Cache", "path": "{{home}}/.claude/extra-cache", "category": "cache", "mode": "directory", "explanation": "valid extra" }}
    ] }}
  }}
}}"#
    );
    h.install_pack("claude-extra", &ext_manifest, None, None);

    let bad_ext = r#"{
  "schemaVersion": "1.0",
  "id": "bad-ext",
  "kind": "extension",
  "extendsClientId": "claude-code",
  "version": "1.0.0",
  "minCoreVersion": "2.0.0",
  "name": "Bad Ext",
  "description": "Tries to declare uninstall",
  "platforms": {
    "macos": { "rules": [
      { "id": "bad-ext-cache", "displayName": "Cache", "path": "{home}/.claude/bad-cache", "category": "cache", "mode": "directory", "explanation": "x" }
    ], "uninstall": { "residues": [] } }
  }
}"#;
    h.install_pack("bad-ext", bad_ext, None, None);

    let result = h.loader(None).load_and_merge(&base_profiles, &base_specs);
    let good_snap = result.snapshots.iter().find(|s| s.id == "claude-extra").unwrap();
    assert_eq!(good_snap.status, PluginLoadStatus::Active);
    assert_eq!(good_snap.rule_count, 1);
    assert_eq!(good_snap.dropped_rules.len(), 1);
    assert_eq!(
        good_snap.dropped_rules[0]
            .reason_message
            .as_ref()
            .map(|m| m.key.as_str()),
        Some("plugin.rule.dropped.idCollision")
    );

    let updated_claude = result
        .merged_profiles
        .iter()
        .find(|p| p.id == "claude-code")
        .unwrap();
    assert_eq!(updated_claude.rules.len(), initial_claude_rule_count + 1);
    assert!(!updated_claude.rules.last().unwrap().include_in_uninstall);
    assert!(updated_claude
        .repo_worktree_paths
        .contains(&".claude-extra/worktrees".to_string()));

    let bad_snap = result.snapshots.iter().find(|s| s.id == "bad-ext").unwrap();
    assert_eq!(bad_snap.status, PluginLoadStatus::Error);
    assert_eq!(
        bad_snap.error_message.as_ref().map(|m| m.key.as_str()),
        Some("plugin.error.extensionUninstallNotAllowed")
    );
}

#[test]
fn safety_guard_drops_dangerous_plugin_rules_and_preserves_protected_and_safe_rules() {
    let h = TestHarness::new();
    let manifest = r#"{
  "schemaVersion": "1.0",
  "id": "mixed-ai",
  "kind": "client",
  "version": "1.0.0",
  "minCoreVersion": "2.0.0",
  "name": "Mixed AI",
  "description": "Contains safe, protected, and unsafe rules",
  "protectedSummary": "Protected credentials",
  "platforms": {
    "macos": { "rules": [
      { "id": "mixed-ssh", "displayName": "SSH", "path": "{home}/.ssh", "category": "cache", "mode": "directory", "explanation": "bad" },
      { "id": "mixed-auth", "displayName": "Auth", "path": "{home}/.mixed-ai/auth.json", "protected": true, "explanation": "protected" },
      { "id": "mixed-cache", "displayName": "Cache", "path": "{home}/.mixed-ai/cache", "category": "cache", "mode": "directory", "explanation": "safe" }
    ] },
    "windows": { "rules": [
      { "id": "mixed-ssh", "displayName": "SSH", "path": "{home}/.ssh", "category": "cache", "mode": "directory", "explanation": "bad" },
      { "id": "mixed-auth", "displayName": "Auth", "path": "{home}/.mixed-ai/auth.json", "protected": true, "explanation": "protected" },
      { "id": "mixed-cache", "displayName": "Cache", "path": "{home}/.mixed-ai/cache", "category": "cache", "mode": "directory", "explanation": "safe" }
    ] },
    "linux": { "rules": [
      { "id": "mixed-ssh", "displayName": "SSH", "path": "{home}/.ssh", "category": "cache", "mode": "directory", "explanation": "bad" },
      { "id": "mixed-auth", "displayName": "Auth", "path": "{home}/.mixed-ai/auth.json", "protected": true, "explanation": "protected" },
      { "id": "mixed-cache", "displayName": "Cache", "path": "{home}/.mixed-ai/cache", "category": "cache", "mode": "directory", "explanation": "safe" }
    ] }
  }
}"#;
    h.install_pack("mixed-ai", manifest, None, None);

    let base_profiles = BuiltInClientRules::profiles_for(h.platform.as_ref(), Some(&h.safety_guard));
    let base_specs = InstallRuleCatalog::specs(h.platform.as_ref());
    let result = h.loader(None).load_and_merge(&base_profiles, &base_specs);

    let snap = &result.snapshots[0];
    assert_eq!(snap.status, PluginLoadStatus::Active);
    assert_eq!(snap.rule_count, 2);
    assert_eq!(snap.dropped_rules.len(), 1);
    assert_eq!(snap.dropped_rules[0].rule_id, "mixed-ssh");

    let profile = result.merged_profiles.iter().find(|p| p.id == "mixed-ai").unwrap();
    let auth_rule = profile.rules.iter().find(|r| r.id == "mixed-auth").unwrap();
    assert_eq!(auth_rule.category, ScanCategory::ProtectedData);
    assert_eq!(auth_rule.recommendation, CleanupRecommendation::NotRecommended);
}

#[test]
fn rejects_blocked_mcp_filenames_null_client_pack_fields_and_builtin_id_conflicts() {
    let h = TestHarness::new();
    let base_profiles = BuiltInClientRules::profiles_for(h.platform.as_ref(), Some(&h.safety_guard));
    let base_specs = InstallRuleCatalog::specs(h.platform.as_ref());

    // 1. Built-in ID conflict ("claude-code")
    h.install_pack(
        "claude-code",
        &full_client_manifest("claude-code", "Shadow Claude", "2.0.0"),
        None,
        None,
    );

    // 2. Blocked MCP filename (`auth.json`)
    let blocked_mcp = r#"{
  "schemaVersion": "1.0",
  "id": "bad-mcp",
  "kind": "client",
  "version": "1.0.0",
  "minCoreVersion": "2.0.0",
  "name": "Bad MCP",
  "description": "Targets auth.json as mcpConfig",
  "protectedSummary": "Protected",
  "inventory": {
    "macos": [
      { "kind": "mcpConfig", "path": "{home}/.bad/auth.json", "format": "json", "servers": ["mcpServers"] }
    ]
  },
  "platforms": {
    "macos": { "rules": [{ "id": "r1", "displayName": "Cache", "path": "{home}/.bad/cache", "category": "cache", "mode": "directory", "explanation": "x" }] }
  }
}"#;
    h.install_pack("bad-mcp", blocked_mcp, None, None);

    // 3. Explicit null field inside ProjectSpaceHint (must fail deserialization like Swift ClientPackField)
    let null_hint = r#"{
  "schemaVersion": "1.0",
  "id": "null-hint",
  "kind": "client",
  "version": "1.0.0",
  "minCoreVersion": "2.0.0",
  "name": "Null Hint",
  "description": "Explicit null in projectSpaceHints",
  "protectedSummary": "Protected",
  "projectSpaceHints": [
    { "type": "dateBucket", "component": "Codex", "containerDepth": null }
  ],
  "platforms": {
    "macos": { "rules": [{ "id": "r1", "displayName": "Cache", "path": "{home}/.nh/cache", "category": "cache", "mode": "directory", "explanation": "x" }] }
  }
}"#;
    h.install_pack("null-hint", null_hint, None, None);

    // 4. Directory mismatch
    h.install_pack(
        "wrong-dir",
        &full_client_manifest("real-id", "Dir mismatch", "2.0.0"),
        None,
        None,
    );

    let result = h.loader(None).load_and_merge(&base_profiles, &base_specs);
    let by_id: std::collections::HashMap<_, _> =
        result.snapshots.iter().map(|s| (s.id.as_str(), s)).collect();

    assert_eq!(
        by_id["claude-code"].error_message.as_ref().map(|m| m.key.as_str()),
        Some("plugin.error.idConflictsWithBuiltIn")
    );
    assert_eq!(
        by_id["bad-mcp"].error_message.as_ref().map(|m| m.key.as_str()),
        Some("plugin.error.invalidManifest")
    );
    assert_eq!(
        by_id["null-hint"].error_message.as_ref().map(|m| m.key.as_str()),
        Some("plugin.error.invalidManifest")
    );
    assert_eq!(
        by_id["wrong-dir"].error_message.as_ref().map(|m| m.key.as_str()),
        Some("plugin.error.directoryMismatch")
    );
}
