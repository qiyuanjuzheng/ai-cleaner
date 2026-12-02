# Client Pack v1 Declarative Plugin System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement Phase 1 of AI Cleaner's purely declarative, cross-platform Client Pack v1 plugin system—covering JSON Schemas, pure-local Swift Core loading/trust-filtering/merging, Tauri Rust Host official-registry fetching & local importing, 4-layer JSON-RPC 2.0 integration, and the bilingual desktop Plugins Manager UI.

**Architecture:** `AICleanerCore` (Swift 6) stays 100% offline and `FoundationEssentials`-compatible, loading installed packs from `<userDataDir>/plugins/installed/<id>/`, verifying `manifest.json` SHA-256 to prevent tampering, enforcing two-tier trust (`officialRegistry` vs `localUnverified`), running `SafetyGuard` over every rule, and merging enabled `client` and append-only `extension` packs into `ScanEngine` and `UninstallPlanner`. Tauri 2 Rust Host (`src-tauri/src/plugins.rs`) handles HTTPS registry fetches (`reqwest`), offline caching, per-file SHA-256 verification, atomic staging/install, and safe local directory/file import. React 19 UI adds `PluginsView`, dynamic PNG logo & `--plugin-accent` branding, and runtime `dtoLocalizers` i18n merging.

**Tech Stack:** Swift 6 (`AICleanerCore`, `AICleanerSidecar`, `XCTest`), Rust / Tauri 2 (`reqwest 0.13`, `serde_json`, `tokio`), React 19 + TypeScript + Vite (`Vitest`, `Playwright`), Python 3 (`jsonschema==4.23.0`).

**Spec:** [2026-12-01-client-plugin-system-design.md](file:///Users/zprial/workspace/github/ai-cleaner/docs/superpowers/specs/2026-12-01-client-plugin-system-design.md)

## Global Constraints

- **Trash-only invariant**: All file/directory cleanup and file-based uninstall targets MUST move to OS Trash / Recycle Bin. Never permanently delete user targets.
- **Zero arbitrary code execution**: Plugins are strictly declarative JSON + PNG (`≤ 128 KB`, PNG magic `89 50 4E 47 0D 0A 1A 0A`, SVG forbidden) + UTF-8 JSON i18n (`≤ 128 KB`, `manifest.json ≤ 256 KB`). No symlinks or reparse points inside plugin packs.
- **Two-tier trust & tamper downgrade**: `officialRegistry` packs get full scan + verified `uninstall`; `localUnverified` packs strip `uninstall`. If a local `officialRegistry` pack's `manifest.json` SHA-256 differs from `plugins-state.json`, downgrade to `localUnverified` with `tampered: true`.
- **Append-only extensions & ID isolation**: Plugin `id` matches `^[a-z0-9][a-z0-9-]{1,38}$` and rejects Windows reserved device names (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`). `kind: "client"` cannot shadow built-in client IDs; `kind: "extension"` can only append non-conflicting `rule.id` entries and never weakens `protected: true` rules.
- **Cross-platform parity**: Swift Core compiles against `FoundationEssentials` on Linux/Windows (no `JSONSerialization`, no `FoundationNetworking`). Plugin root resolves via `platform.userDataDirectory().appendingPathComponent("plugins", isDirectory: true)`.
- **4-layer RPC sync**: Adding `plugins.list`, `plugins.setEnabled`, `plugins.reload` updates `protocol/rpc-v1.schema.json`, `Sources/AICleanerSidecar/SidecarServer.swift`, `apps/desktop/src-tauri/src/sidecar.rs` (`ALLOWED_METHODS`), and `apps/desktop/src/rpc/{types,client}.ts`. Keep `protocolVersion: "1.0"` backward compatible.
- **Frontend rules**: Zero raw colors in CSS (`no-raw-colors.test.ts`), functional at `1020×660` (`layout.test.ts`), zero hardcoded UI strings (`messages/zh-CN.ts` + `messages/en.ts`), zero CJK leaks in English mode (`bilingualViews.test.tsx`).
- **Minimal dependencies**: Zero new SwiftPM, Cargo, or npm dependencies (implement pure-Swift and pure-Rust SHA-256 locally).
- **Toolchain notes**: Run Swift tests in sandbox with `TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox`; run Cargo with `RUSTUP_TOOLCHAIN=1.91.1 cargo test`.

---

## File Map

| Layer | File | Responsibility |
|---|---|---|
| Protocol / Tooling | `protocol/client-pack-v1.schema.json` | JSON Schema for `ClientPack v1` `manifest.json` |
| Protocol / Tooling | `protocol/registry-v1.schema.json` | JSON Schema for official community `registry.json` |
| Protocol / Tooling | `protocol/rpc-v1.schema.json` | Add `plugins.list`, `plugins.setEnabled`, `plugins.reload` |
| Protocol / Tooling | `scripts/validate-client-pack.py` | Pack validator (whitelist, PNG magic, schema, SafetyGuard-equivalent static checks) + `--build-registry` |
| Protocol / Tooling | `scripts/test_validate_client_pack.py` | Unit tests for `validate-client-pack.py` |
| Community Template | `community-plugins/examples/sample-ai-client/{manifest.json,i18n/en.json}` | Reference community Client Pack |
| Community Template | `community-plugins/workflows/validate-and-publish.yml` | CI workflow template for community registry repo |
| Swift Core | `Sources/AICleanerCore/Utilities/CoreSHA256.swift` | Zero-dependency FIPS 180-4 SHA-256 (`FoundationEssentials`-safe) |
| Swift Core | `Sources/AICleanerCore/Plugins/ClientPackModels.swift` | Manifest, state, trust tier, locale bundle, and snapshot models |
| Swift Core | `Sources/AICleanerCore/Plugins/ClientPackStore.swift` | Lenient `plugins-state.json` persistence & safe directory listing |
| Swift Core | `Sources/AICleanerCore/Plugins/ClientPackLoader.swift` | Manifest decoding, SHA-256 tamper check, template expansion, `SafetyGuard` filtering, PNG logo encoding, profile/install merging |
| Swift Core | `Sources/AICleanerCore/Uninstall/InstallRuleCatalog.swift` | Expose `ClientInstallSpec.resolve` helper for reuse by `ClientPackLoader` |
| Swift Core | `Sources/AICleanerCore/Services/ScanEngine.swift` | Support refreshing merged profiles cleanly |
| Swift Sidecar | `Sources/AICleanerSidecar/SidecarServer.swift` | Wire `ClientPackLoader`, handle `plugins.list` / `plugins.setEnabled` / `plugins.reload`, rebuild active `ScanEngine` & `UninstallPlanner` |
| Swift Tests | `Tests/AICleanerCoreTests/ClientPackStoreTests.swift` | SHA-256 + `ClientPackStore` tests |
| Swift Tests | `Tests/AICleanerCoreTests/ClientPackLoaderTests.swift` | Validation, tamper downgrade, trust filtering, extension merge, cross-platform tests |
| Swift Tests | `Tests/AICleanerSidecarTests/SidecarFlowTests.swift` | `plugins.*` + `scan.start` integration test |
| Tauri Rust Host | `apps/desktop/src-tauri/src/plugins.rs` | Pure-Rust SHA-256, PNG check, HTTPS registry fetch + cache, verified atomic install, local import, remove, and Cargo tests |
| Tauri Rust Host | `apps/desktop/src-tauri/src/sidecar.rs` | Add `plugins.list`, `plugins.setEnabled`, `plugins.reload` to `ALLOWED_METHODS` |
| Tauri Rust Host | `apps/desktop/src-tauri/src/lib.rs` | Register `plugins` module & 4 Tauri commands |
| Frontend RPC & Lib | `apps/desktop/src/rpc/types.ts`, `apps/desktop/src/rpc/client.ts` | Typed `plugins.*` DTOs & client methods |
| Frontend RPC & Lib | `apps/desktop/src/lib/pluginHost.ts` | Tauri `invoke` bridge for Rust plugin commands |
| Frontend Branding/i18n | `apps/desktop/src/lib/theme.ts`, `apps/desktop/src/components/ClientLogo.tsx` | Dynamic PNG data-URL logos & validated `--plugin-accent` colors |
| Frontend Branding/i18n | `apps/desktop/src/i18n/dtoLocalizers.ts`, `messages/{zh-CN,en}.ts` | Dynamic plugin locale registry + bilingual Plugins UI copy |
| Frontend UI | `apps/desktop/src/views/PluginsView.tsx`, `PluginsView.css` | Installed + Community Registry tabs, permission modal, local import, diagnostics |
| Frontend UI | `apps/desktop/src/components/Sidebar.tsx`, `apps/desktop/src/App.tsx` | Sidebar route `{ kind: 'plugins' }`, boot sync, safe removal fallback |
| Frontend Tests | `apps/desktop/src/views/PluginsView.test.tsx`, `rpc/protocol.test.ts`, `i18n/dtoLocalizers.test.ts`, `i18n/bilingualViews.test.tsx`, `e2e/plugins.spec.ts` | Unit, protocol, bilingual, layout, and real-sidecar E2E coverage |

---

### Task 1: Client Pack & Registry JSON Schemas + Validator Script + Example Pack

**Files:**
- Create: `protocol/client-pack-v1.schema.json`
- Create: `protocol/registry-v1.schema.json`
- Create: `scripts/validate-client-pack.py`
- Create: `community-plugins/examples/sample-ai-client/manifest.json`
- Create: `community-plugins/examples/sample-ai-client/i18n/en.json`
- Test: `scripts/test_validate_client_pack.py`

**Interfaces:**
- Produces:
  - `protocol/client-pack-v1.schema.json` (JSON Schema Draft 2020-12)
  - `protocol/registry-v1.schema.json` (JSON Schema Draft 2020-12)
  - CLI `python3 scripts/validate-client-pack.py <pack-dir-or-plugins-root> [--build-registry <out.json> --base-url <url>]` returning exit code `0` on success, non-zero on schema/security violation.

- [ ] **Step 1: Write the failing validator unit tests**

Create `scripts/test_validate_client_pack.py`:

```python
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "scripts" / "validate-client-pack.py"
PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc`\x00\x00"
    b"\x00\x02\x00\x01\xe2!\xbc3\x00\x00\x00\x00IEND\xaeB`\x82"
)


class ValidateClientPackTests(unittest.TestCase):
    def run_validator(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            capture_output=True,
            text=True,
            check=False,
        )

    def test_valid_client_pack_and_registry_generation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            plugins_root = Path(tmp) / "plugins"
            pack = plugins_root / "acme-ai"
            (pack / "i18n").mkdir(parents=True)
            (pack / "logo.png").write_bytes(PNG_1X1)
            (pack / "i18n" / "en.json").write_text(
                json.dumps(
                    {
                        "name": "Acme AI",
                        "description": "Acme AI sessions and cache",
                        "protectedSummary": "Protects credentials",
                        "rules": {
                            "acme-cache": {
                                "displayName": "Cache",
                                "explanation": "Rebuildable cache.",
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            (pack / "manifest.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": "1.0",
                        "id": "acme-ai",
                        "kind": "client",
                        "version": "1.0.0",
                        "minCoreVersion": "2.0.0",
                        "name": "Acme AI",
                        "author": "acme-dev",
                        "description": "Acme AI 缓存",
                        "protectedSummary": "已保护登录凭据",
                        "symbolName": "sparkles",
                        "accentColor": "#5B6CFF",
                        "platforms": {
                            "macos": {
                                "rules": [
                                    {
                                        "id": "acme-cache",
                                        "displayName": "缓存",
                                        "path": "{caches}/AcmeAI",
                                        "category": "cache",
                                        "mode": "directory",
                                        "explanation": "可重建缓存。",
                                    }
                                ]
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            registry_out = Path(tmp) / "registry.json"
            proc = self.run_validator(
                str(plugins_root),
                "--build-registry",
                str(registry_out),
                "--base-url",
                "https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/plugins/",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            registry = json.loads(registry_out.read_text(encoding="utf-8"))
            self.assertEqual(registry["registryVersion"], "1.0")
            self.assertEqual(len(registry["plugins"]), 1)
            self.assertIn("manifest.json", registry["plugins"][0]["files"])
            self.assertEqual(len(registry["plugins"][0]["files"]["manifest.json"]["sha256"]), 64)

    def test_rejects_svg_logo_and_builtin_id_collision(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "codex"
            pack.mkdir()
            (pack / "logo.svg").write_text("<svg></svg>", encoding="utf-8")
            (pack / "manifest.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": "1.0",
                        "id": "codex",
                        "kind": "client",
                        "version": "1.0.0",
                        "minCoreVersion": "2.0.0",
                        "name": "Fake Codex",
                        "description": "Conflict",
                        "protectedSummary": "Conflict",
                        "platforms": {
                            "macos": {
                                "rules": [
                                    {
                                        "id": "fake-cache",
                                        "displayName": "Cache",
                                        "path": "{caches}/Fake",
                                        "category": "cache",
                                        "mode": "directory",
                                        "explanation": "Cache",
                                    }
                                ]
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            proc = self.run_validator(str(pack))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("disallowed file", proc.stderr.lower() + proc.stdout.lower())

    def test_rejects_invalid_png_magic_and_extension_with_uninstall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pack = Path(tmp) / "codex-extra"
            pack.mkdir()
            (pack / "logo.png").write_bytes(b"NOT_A_PNG")
            (pack / "manifest.json").write_text(
                json.dumps(
                    {
                        "schemaVersion": "1.0",
                        "id": "codex-extra",
                        "kind": "extension",
                        "extendsClientId": "codex",
                        "version": "1.0.0",
                        "minCoreVersion": "2.0.0",
                        "name": "Codex Extra",
                        "description": "Extra",
                        "platforms": {
                            "macos": {
                                "rules": [
                                    {
                                        "id": "codex-extra-cache",
                                        "displayName": "Extra Cache",
                                        "path": "{caches}/CodexExtra",
                                        "category": "cache",
                                        "mode": "directory",
                                        "explanation": "Extra cache",
                                    }
                                ],
                                "uninstall": {"residues": [{"id": "bad", "displayName": "Bad", "path": "{caches}/Bad"}]},
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            proc = self.run_validator(str(pack))
            self.assertNotEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main()
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m unittest scripts/test_validate_client_pack.py -v`
Expected: FAIL (`scripts/validate-client-pack.py` does not exist)

- [ ] **Step 3: Create `protocol/client-pack-v1.schema.json` and `protocol/registry-v1.schema.json`**

Create `protocol/client-pack-v1.schema.json` reusing the exact rule definitions from `protocol/rules-v1.schema.json` and uninstall block definitions from `protocol/install-rules-v1.schema.json`:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "AI Cleaner Client Pack v1 Manifest",
  "type": "object",
  "required": ["schemaVersion", "id", "kind", "version", "minCoreVersion", "name", "description", "platforms"],
  "additionalProperties": false,
  "properties": {
    "$schema": { "type": "string" },
    "schemaVersion": { "const": "1.0" },
    "id": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{1,38}$" },
    "kind": { "enum": ["client", "extension"] },
    "extendsClientId": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{1,38}$" },
    "version": { "type": "string", "pattern": "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
    "minCoreVersion": { "type": "string", "pattern": "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
    "name": { "type": "string", "minLength": 1, "maxLength": 64 },
    "author": { "type": "string", "minLength": 1, "maxLength": 64 },
    "homepage": { "type": "string", "pattern": "^https://.+" },
    "description": { "type": "string", "minLength": 1, "maxLength": 300 },
    "protectedSummary": { "type": "string", "minLength": 1, "maxLength": 300 },
    "symbolName": { "type": "string", "minLength": 1, "maxLength": 40 },
    "accentColor": { "type": "string", "pattern": "^#[0-9A-Fa-f]{6}$" },
    "platforms": {
      "type": "object",
      "minProperties": 1,
      "additionalProperties": false,
      "properties": {
        "macos": { "$ref": "#/$defs/platformEntry" },
        "windows": { "$ref": "#/$defs/platformEntry" },
        "linux": { "$ref": "#/$defs/platformEntry" }
      }
    }
  },
  "allOf": [
    {
      "if": { "properties": { "kind": { "const": "client" } } },
      "then": { "required": ["protectedSummary"], "not": { "required": ["extendsClientId"] } }
    },
    {
      "if": { "properties": { "kind": { "const": "extension" } } },
      "then": {
        "required": ["extendsClientId"],
        "properties": {
          "platforms": {
            "properties": {
              "macos": { "not": { "required": ["uninstall"] } },
              "windows": { "not": { "required": ["uninstall"] } },
              "linux": { "not": { "required": ["uninstall"] } }
            }
          }
        }
      }
    }
  ],
  "$defs": {
    "platformEntry": {
      "type": "object",
      "required": ["rules"],
      "additionalProperties": false,
      "properties": {
        "rules": {
          "type": "array",
          "minItems": 1,
          "items": {
            "oneOf": [
              { "$ref": "rules-v1.schema.json#/$defs/rule" },
              { "$ref": "rules-v1.schema.json#/$defs/protectedRule" },
              { "$ref": "rules-v1.schema.json#/$defs/templateUse" }
            ]
          }
        },
        "uninstall": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "apps": { "type": "array", "items": { "$ref": "install-rules-v1.schema.json#/$defs/app" } },
            "packages": { "type": "array", "items": { "$ref": "install-rules-v1.schema.json#/$defs/package" } },
            "binaries": { "type": "array", "items": { "$ref": "install-rules-v1.schema.json#/$defs/binary" } },
            "residues": { "type": "array", "items": { "$ref": "install-rules-v1.schema.json#/$defs/residue" } },
            "dataRoots": { "type": "array", "items": { "$ref": "install-rules-v1.schema.json#/$defs/dataRoot" } }
          }
        }
      }
    }
  }
}
```

Create `protocol/registry-v1.schema.json`:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "AI Cleaner Community Plugin Registry v1",
  "type": "object",
  "required": ["registryVersion", "generatedAt", "baseUrl", "plugins"],
  "additionalProperties": false,
  "properties": {
    "$schema": { "type": "string" },
    "registryVersion": { "const": "1.0" },
    "generatedAt": { "type": "string", "minLength": 1 },
    "baseUrl": { "type": "string", "pattern": "^https://.+/$" },
    "plugins": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["id", "kind", "version", "minCoreVersion", "name", "description", "platforms", "hasUninstall", "files"],
        "additionalProperties": false,
        "properties": {
          "id": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{1,38}$" },
          "kind": { "enum": ["client", "extension"] },
          "extendsClientId": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{1,38}$" },
          "version": { "type": "string", "pattern": "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
          "minCoreVersion": { "type": "string", "pattern": "^[0-9]+\\.[0-9]+\\.[0-9]+$" },
          "name": { "type": "string", "minLength": 1 },
          "author": { "type": "string", "minLength": 1 },
          "homepage": { "type": "string", "pattern": "^https://.+" },
          "description": { "type": "string", "minLength": 1 },
          "descriptionEn": { "type": "string", "minLength": 1 },
          "accentColor": { "type": "string", "pattern": "^#[0-9A-Fa-f]{6}$" },
          "platforms": {
            "type": "array",
            "minItems": 1,
            "uniqueItems": true,
            "items": { "enum": ["macos", "windows", "linux"] }
          },
          "hasUninstall": { "type": "boolean" },
          "files": {
            "type": "object",
            "required": ["manifest.json"],
            "additionalProperties": false,
            "properties": {
              "manifest.json": { "$ref": "#/$defs/fileDigest" },
              "logo.png": { "$ref": "#/$defs/fileDigest" },
              "logo-light.png": { "$ref": "#/$defs/fileDigest" },
              "logo-dark.png": { "$ref": "#/$defs/fileDigest" },
              "i18n/en.json": { "$ref": "#/$defs/fileDigest" },
              "i18n/zh-CN.json": { "$ref": "#/$defs/fileDigest" }
            }
          }
        }
      }
    }
  },
  "$defs": {
    "fileDigest": {
      "type": "object",
      "required": ["sha256", "bytes"],
      "additionalProperties": false,
      "properties": {
        "sha256": { "type": "string", "pattern": "^[0-9a-f]{64}$" },
        "bytes": { "type": "integer", "minimum": 1, "maximum": 262144 }
      }
    }
  }
}
```

- [ ] **Step 4: Implement `scripts/validate-client-pack.py` and sample pack**

Create `scripts/validate-client-pack.py` with:
- Exact file whitelist (`manifest.json`, `logo.png`, `logo-light.png`, `logo-dark.png`, `i18n/en.json`, `i18n/zh-CN.json`), rejecting symlinks and oversized files (`256 KB` manifest, `128 KB` PNG/i18n).
- PNG magic check (`b"\x89PNG\r\n\x1a\n"`).
- `jsonschema.Draft202012Validator` backed by `referencing.Registry` resolving local `protocol/*.schema.json`.
- Built-in client ID collision check (loading IDs from `rules/{macos,windows,linux}.json`) and Windows reserved device name rejection.
- `--build-registry <out.json> --base-url <https://.../>` generating and self-validating `registry.json` with per-file SHA-256 digests.

Create `community-plugins/examples/sample-ai-client/manifest.json` and `community-plugins/examples/sample-ai-client/i18n/en.json` as a valid reference pack.

- [ ] **Step 5: Run validator tests and validate sample pack**

Run:
```bash
python3 -m unittest scripts/test_validate_client_pack.py -v
python3 scripts/validate-client-pack.py community-plugins/examples/sample-ai-client
```
Expected: All unit tests PASS, exit code 0.

- [ ] **Step 6: Commit**

```bash
git add protocol/client-pack-v1.schema.json protocol/registry-v1.schema.json scripts/validate-client-pack.py scripts/test_validate_client_pack.py community-plugins/examples/sample-ai-client/
git commit -m "feat(plugins): add Client Pack v1 and registry schemas with validator"
```

---

### Task 2: Pure-Swift SHA-256, `ClientPackModels`, and `ClientPackStore`

**Files:**
- Create: `Sources/AICleanerCore/Utilities/CoreSHA256.swift`
- Create: `Sources/AICleanerCore/Plugins/ClientPackModels.swift`
- Create: `Sources/AICleanerCore/Plugins/ClientPackStore.swift`
- Test: `Tests/AICleanerCoreTests/ClientPackStoreTests.swift`

**Interfaces:**
- Produces:
  - `CoreSHA256.hexDigest(of data: Data) -> String` (lowercase 64-char hex)
  - `PluginTrustTier` (`officialRegistry`, `localUnverified`), `PluginKind` (`client`, `extension`), `PluginLoadStatus` (`active`, `disabled`, `error`)
  - `PluginStateRecord`, `PluginStateFile`, `PluginLocaleBundle`, `DroppedPluginRule`, `InstalledPluginSnapshot`
  - `ClientPackStore`:
    - `public init(platform: any PlatformAdapter = HostPlatformAdapter.shared, pluginsRoot: URL? = nil)`
    - `public func loadState() -> PluginStateFile`
    - `public func saveState(_ state: PluginStateFile) throws`
    - `public func setEnabled(pluginID: String, enabled: Bool) throws -> PluginStateFile`
    - `public func installedPluginDirectories() -> [URL]`
    - `public func readWhitelistedFile(in packDir: URL, relativePath: String, maxBytes: Int) -> Data?`

- [ ] **Step 1: Write failing tests in `Tests/AICleanerCoreTests/ClientPackStoreTests.swift`**

```swift
import AICleanerCore
import Foundation
import XCTest

final class ClientPackStoreTests: XCTestCase {
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "ClientPackStoreTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
    }

    func testCoreSHA256MatchesKnownTestVectors() {
        XCTAssertEqual(
            CoreSHA256.hexDigest(of: Data()),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        )
        XCTAssertEqual(
            CoreSHA256.hexDigest(of: Data("abc".utf8)),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        )
    }

    func testStoreLenientlyLoadsUnknownFieldsAndPersistsEnabledToggle() throws {
        let root = try sandbox.createDirectory(relativeToHome: "plugins-root")
        let stateURL = root.appendingPathComponent("plugins-state.json")
        let legacyJSON = """
        {
          "schemaVersion": 1,
          "unknownFutureField": true,
          "plugins": {
            "acme-ai": {
              "enabled": true,
              "trustTier": "officialRegistry",
              "manifestSha256": "deadbeef",
              "installedAt": "2026-12-01T00:00:00Z",
              "extraMeta": "ignored"
            }
          }
        }
        """
        try legacyJSON.write(to: stateURL, atomically: true, encoding: .utf8)

        let store = ClientPackStore(platform: HostPlatformAdapter.shared, pluginsRoot: root)
        let loaded = store.loadState()
        XCTAssertEqual(loaded.plugins["acme-ai"]?.enabled, true)
        XCTAssertEqual(loaded.plugins["acme-ai"]?.trustTier, .officialRegistry)

        let updated = try store.setEnabled(pluginID: "acme-ai", enabled: false)
        XCTAssertEqual(updated.plugins["acme-ai"]?.enabled, false)
        XCTAssertEqual(store.loadState().plugins["acme-ai"]?.enabled, false)
    }

    func testStoreRefusesSymlinksAndNonWhitelistedRelativePaths() throws {
        let root = try sandbox.createDirectory(relativeToHome: "plugins-root")
        let packDir = try sandbox.createDirectory(relativeToHome: "plugins-root/installed/acme-ai")
        try "{}".write(to: packDir.appendingPathComponent("manifest.json"), atomically: true, encoding: .utf8)

        let store = ClientPackStore(platform: HostPlatformAdapter.shared, pluginsRoot: root)
        XCTAssertNotNil(store.readWhitelistedFile(in: packDir, relativePath: "manifest.json", maxBytes: 256 * 1024))
        XCTAssertNil(store.readWhitelistedFile(in: packDir, relativePath: "../plugins-state.json", maxBytes: 256 * 1024))
        XCTAssertNil(store.readWhitelistedFile(in: packDir, relativePath: "evil.sh", maxBytes: 256 * 1024))
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox --filter ClientPackStoreTests`
Expected: FAIL (types `CoreSHA256`, `ClientPackStore` not defined)

- [ ] **Step 3: Implement `CoreSHA256.swift`, `ClientPackModels.swift`, and `ClientPackStore.swift`**

- `CoreSHA256.swift`: Pure Swift FIPS 180-4 SHA-256 operating on `[UInt8]` / `Data` (imports `FoundationEssentials` with `#else import Foundation`), returning lowercase 64-char hex string.
- `ClientPackModels.swift`: Define `PluginTrustTier`, `PluginKind`, `PluginLoadStatus`, `PluginStateRecord`, `PluginStateFile`, `PluginLocaleRuleCopy`, `PluginLocaleBundle`, `DroppedPluginRule`, `InstalledPluginSnapshot`, plus static `ClientPackValidation.isValidPluginID(_:)` (regex `^[a-z0-9][a-z0-9-]{1,38}$` + Windows reserved device name check) and `ClientPackValidation.isValidPNG(_:)` (checks `89 50 4E 47 0D 0A 1A 0A`).
- `ClientPackStore.swift`:
  - Uses `platform.userDataDirectory().appendingPathComponent("plugins", isDirectory: true)` by default.
  - `loadState()` decodes leniently (defaults missing/corrupt file to empty `PluginStateFile(plugins: [:])`).
  - `saveState(_:)` writes atomically via temp file + replace.
  - `installedPluginDirectories()` lists `installed/` subdirectories via `platform.contentsOfDirectory(at:)`, skipping symlinks/reparse points and non-directories.
  - `readWhitelistedFile(in:relativePath:maxBytes:)` enforces the exact whitelist `["manifest.json", "logo.png", "logo-light.png", "logo-dark.png", "i18n/en.json", "i18n/zh-CN.json"]`, checks `platform.identity(at:)?.kind == .regular` (rejecting symlinks), and reads via `platform.openReadOnlyRegularFile(at:)` up to `maxBytes + 1` (rejecting files exceeding `maxBytes`).

- [ ] **Step 4: Run tests to verify pass**

Run: `TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox --filter ClientPackStoreTests`
Expected: PASS (3/3 tests)

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Utilities/CoreSHA256.swift Sources/AICleanerCore/Plugins/ClientPackModels.swift Sources/AICleanerCore/Plugins/ClientPackStore.swift Tests/AICleanerCoreTests/ClientPackStoreTests.swift
git commit -m "feat(core): add CoreSHA256, ClientPack models, and ClientPackStore"
```

---

### Task 3: Swift Core `ClientPackLoader` (Validation, Tamper Downgrade, Trust Filtering & Merge)

**Files:**
- Modify: `Sources/AICleanerCore/Uninstall/InstallRuleCatalog.swift` (expose `public static func resolveSpec(profileID:rawJSON:platform:)` or public raw structs for plugin uninstall decoding)
- Create: `Sources/AICleanerCore/Plugins/ClientPackLoader.swift`
- Test: `Tests/AICleanerCoreTests/ClientPackLoaderTests.swift`

**Interfaces:**
- Consumes: `CoreSHA256`, `ClientPackStore`, `ClientPackModels`, `SafetyGuard`, `BuiltInClientRules`, `InstallRuleCatalog`
- Produces:
  - `public struct LoadedPluginCatalog: Sendable`:
    - `public let snapshots: [InstalledPluginSnapshot]`
    - `public let mergedProfiles: [AIClientProfile]`
    - `public let mergedInstallSpecs: [String: ClientInstallSpec]`
  - `public struct ClientPackLoader: Sendable`:
    - `public static let currentCoreVersion = "2.0.0"` (bumpable constant matching app version)
    - `public init(platform: any PlatformAdapter = HostPlatformAdapter.shared, safetyGuard: SafetyGuard? = nil, store: ClientPackStore? = nil, currentCoreVersion: String = ClientPackLoader.currentCoreVersion)`
    - `public func loadAndMerge(builtInProfiles: [AIClientProfile], builtInInstallSpecs: [String: ClientInstallSpec]) -> LoadedPluginCatalog`

- [ ] **Step 1: Write failing tests in `Tests/AICleanerCoreTests/ClientPackLoaderTests.swift`**

Write test cases covering:
1. `testLoadsOfficialClientPackWithElectronTemplateUninstallAndLocales`: verifies `electronCache` expansion, `officialRegistry` keeps `uninstallActive == true`, loads PNG `logoDataUrl` and `locales["en"]`, merges into `mergedProfiles` and `mergedInstallSpecs`.
2. `testTamperedOfficialManifestDowngradesToLocalUnverifiedAndStripsUninstall`: modifies `manifest.json` after recording original SHA-256 in `plugins-state.json`, asserts `trustTier == .localUnverified`, `tampered == true`, `uninstallActive == false`, `mergedInstallSpecs["acme-ai"] == nil`, while safe scan rules still load.
3. `testLocalUnverifiedPackAlwaysStripsUninstallAndDropsUnsafeSafetyGuardRules`: creates a `localUnverified` pack with 1 valid rule (`{caches}/AcmeCache`), 1 unsafe rule (`{home}/.ssh`), and 1 `uninstall` block; asserts only the valid rule survives, `droppedRules.count == 1`, and `uninstallActive == false`.
4. `testRejectsBuiltInIDCollisionAndUnsupportedMinCoreVersion`: asserts `kind: "client"` with `id: "codex"` returns `status == .error` (`plugin.error.idConflictsWithBuiltIn`), and `minCoreVersion: "99.0.0"` returns `status == .error` (`plugin.error.coreVersionTooOld`).
5. `testExtensionPackAppendsRulesOnlyWithoutOverridingExistingOrProtectedRules`: creates `kind: "extension"`, `extendsClientId: "codex"` containing 1 new rule and 1 colliding `rule.id` (`codex-cli-cache`); asserts new rule is appended to `codex`, original `codex-cli-cache` and all `protected` rules remain untouched, and colliding rule appears in `droppedRules`.

- [ ] **Step 2: Run test to verify it fails**

Run: `TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox --filter ClientPackLoaderTests`
Expected: FAIL (`ClientPackLoader` not defined)

- [ ] **Step 3: Refactor `InstallRuleCatalog.swift` helper & implement `ClientPackLoader.swift`**

- In `InstallRuleCatalog.swift`: add `static func decodePluginSpec(profileID: String, from rawData: Data, platform: any PlatformAdapter) throws -> ClientInstallSpec` reusing the exact `RawClient` resolution and `PackageManagerRunner.isValidPackageName` validation.
- In `ClientPackLoader.swift`:
  - Parse `manifest.json` via `JSONDecoder`.
  - Validate `schemaVersion == "1.0"`, `ClientPackValidation.isValidPluginID(manifest.id)`, directory name == `manifest.id`, SemVer comparison `compareSemVer(currentCoreVersion, manifest.minCoreVersion) >= 0`.
  - Compute `CoreSHA256.hexDigest(of: manifestData)` and compare against `stateRecord.manifestSha256` when `stateRecord.trustTier == .officialRegistry` -> downgrade on mismatch.
  - Expand `electronCache` template entries (matching `scripts/generate-built-in-rules.py` exactly: `Cache`, `Code Cache`, `GPUCache`, `DawnGraphiteCache`, `DawnWebGPUCache`, `ShaderCache`, optional `CachedData`).
  - Resolve `{placeholder}/relative` against `platform.resolve(PathPlaceholder(rawValue:))`; drop rules whose placeholder doesn't apply or that fail `safetyGuard.validateBuiltInContainer` / `safetyGuard.validateTarget`, recording `DroppedPluginRule(ruleID:path:reason:reasonMessage:)`.
  - Load optional PNGs (`logo.png`, `logo-light.png`, `logo-dark.png`) validated with `ClientPackValidation.isValidPNG`, base64-encoded to `"data:image/png;base64,..."`.
  - Load optional `i18n/en.json` and `i18n/zh-CN.json` into `[String: PluginLocaleBundle]`.
  - Merge built-in profiles + active `client` packs (sorted by `id`) + active `extension` packs (append-only, sorted by `id`).

- [ ] **Step 4: Run tests to verify pass**

Run: `TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox --filter ClientPackLoaderTests`
Expected: PASS (5/5 tests)

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Uninstall/InstallRuleCatalog.swift Sources/AICleanerCore/Plugins/ClientPackLoader.swift Tests/AICleanerCoreTests/ClientPackLoaderTests.swift
git commit -m "feat(core): implement ClientPackLoader with trust tiers, tamper detection, and merge"
```

---

### Task 4: Wire Plugins into `ScanEngine`, `SidecarServer`, and 4-Layer JSON-RPC (`plugins.*`)

**Files:**
- Modify: `protocol/rpc-v1.schema.json`
- Modify: `Sources/AICleanerSidecar/SidecarServer.swift`
- Modify: `apps/desktop/src-tauri/src/sidecar.rs:15-50`
- Modify: `apps/desktop/src/rpc/types.ts`
- Modify: `apps/desktop/src/rpc/client.ts`
- Test: `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`
- Test: `apps/desktop/src/rpc/protocol.test.ts`

**Interfaces:**
- Consumes: `ClientPackLoader`, `ClientPackStore`, `LoadedPluginCatalog`
- Produces:
  - JSON-RPC methods (whitelisted in all 4 layers):
    - `plugins.list` `{}` → `{ plugins: InstalledPluginDTO[] }`
    - `plugins.setEnabled` `{ id: string, enabled: boolean }` → `{ plugin: InstalledPluginDTO }`
    - `plugins.reload` `{}` → `{ plugins: InstalledPluginDTO[] }`

- [ ] **Step 1: Write failing Swift sidecar & TS protocol tests**

In `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`, add `testPluginsListReloadSetEnabledAndScanIntegration`:
- Installs a valid local plugin directory under `sandbox/plugins/installed/acme-ai/` (`manifest.json` scanning `{caches}/AcmeAI` + real test file inside `{caches}/AcmeAI/blob.dat`).
- Calls `core.handshake`, `plugins.list` (verifies `acme-ai` is active, `trustTier == "localUnverified"`, `uninstallActive == false`), `scan.start` (verifies `acme-ai` appears in `clients.list` and `items.query`), `plugins.setEnabled(id: "acme-ai", enabled: false)` (verifies status becomes `disabled` and next `scan.start` excludes `acme-ai`), then adds a new plugin on disk and calls `plugins.reload` (verifies hot discovery without restarting sidecar).

In `apps/desktop/src/rpc/protocol.test.ts`, assert `plugins.list`, `plugins.setEnabled`, and `plugins.reload` exist in `protocol/rpc-v1.schema.json` and `ALLOWED_METHODS` in `src-tauri/src/sidecar.rs`.

- [ ] **Step 2: Run tests to verify they fail**

Run:
```bash
TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox --filter testPluginsListReloadSetEnabledAndScanIntegration
cd apps/desktop && npx vitest run src/rpc/protocol.test.ts
```
Expected: FAIL (`Method not found: plugins.list` / schema mismatch)

- [ ] **Step 3: Update all 4 RPC layers**

1. `protocol/rpc-v1.schema.json`: Add `plugins.list`, `plugins.setEnabled` (`additionalProperties: false`, required `["id", "enabled"]`), `plugins.reload` (`additionalProperties: false`).
2. `Sources/AICleanerSidecar/SidecarServer.swift`:
   - Change `scanner` and `uninstallPlanner` to `private var` (rebuilt cleanly via helper `reloadPluginCatalog()` when `scanner` wasn't injected as a test mock!).
   - Hold `private let pluginStore: ClientPackStore`, `private let pluginLoader: ClientPackLoader`, `private var pluginSnapshots: [InstalledPluginSnapshot]`.
   - Call `reloadPluginCatalog()` in `init` (when using default `ScanEngine`) and in `plugins.setEnabled` / `plugins.reload`.
   - Add RPC dispatch cases `"plugins.list"`, `"plugins.setEnabled"`, `"plugins.reload"` and `serializePluginSnapshot(_:) -> RPCValue`.
3. `apps/desktop/src-tauri/src/sidecar.rs`: Append `"plugins.list"`, `"plugins.setEnabled"`, `"plugins.reload"` to `ALLOWED_METHODS`.
4. `apps/desktop/src/rpc/types.ts` & `apps/desktop/src/rpc/client.ts`: Add `PluginTrustTier`, `PluginKind`, `PluginLoadStatus`, `DroppedPluginRuleDTO`, `PluginLocaleBundleDTO`, `InstalledPluginDTO`, and `client.pluginsList()`, `client.pluginsSetEnabled(id, enabled)`, `client.pluginsReload()`.

- [ ] **Step 4: Run Swift, Rust, and TS protocol tests to verify pass**

Run:
```bash
TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox --filter SidecarFlowTests
cd apps/desktop && npx vitest run src/rpc/protocol.test.ts && npm run typecheck
cd apps/desktop/src-tauri && RUSTUP_TOOLCHAIN=1.91.1 cargo test sidecar
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add protocol/rpc-v1.schema.json Sources/AICleanerSidecar/SidecarServer.swift apps/desktop/src-tauri/src/sidecar.rs apps/desktop/src/rpc/types.ts apps/desktop/src/rpc/client.ts Tests/AICleanerSidecarTests/SidecarFlowTests.swift apps/desktop/src/rpc/protocol.test.ts
git commit -m "feat(rpc): wire ClientPackLoader into sidecar and expose plugins.* RPC methods"
```

---

### Task 5: Tauri Rust Host Plugin Registry, Verified Installer & Local Importer

**Files:**
- Create: `apps/desktop/src-tauri/src/plugins.rs`
- Modify: `apps/desktop/src-tauri/src/lib.rs`

**Interfaces:**
- Produces Tauri commands registered in `lib.rs`:
  - `plugins_fetch_registry(force_refresh: Option<bool>) -> Result<RegistryFetchResponse, HostError>`
  - `plugins_install_from_registry(plugin_id: String) -> Result<PluginInstallResult, HostError>`
  - `plugins_import_local(source_path: String) -> Result<PluginInstallResult, HostError>`
  - `plugins_remove(plugin_id: String) -> Result<(), HostError>`

- [ ] **Step 1: Write failing Rust unit & mock-HTTP tests inside `apps/desktop/src-tauri/src/plugins.rs`**

Test cases (using `tokio::net::TcpListener` local HTTP server + `PluginManager::with_config(root, registry_url, allow_http_for_test)`):
1. `sha256_matches_nist_vectors` (empty string & `"abc"`).
2. `fetch_registry_caches_and_falls_back_when_offline` (fetch succeeds -> writes `registry-cache.json` -> server stops -> second fetch returns `from_cache: true`).
3. `install_from_registry_verifies_sha256_and_atomically_installs` (installs valid pack -> verifies `installed/acme-ai/manifest.json` + `plugins-state.json` has `trustTier: "officialRegistry"` and matching `manifestSha256`).
4. `install_from_registry_rejects_sha256_mismatch_and_disallowed_filename` (corrupted byte returns `HostError` `host.plugins.checksumMismatch` and leaves `installed/` untouched; `../evil.txt` returns `host.plugins.disallowedFile`).
5. `import_local_accepts_dir_and_single_manifest_and_rejects_bad_png_or_symlink` (verifies `localUnverified` state, rejects fake PNG bytes with `host.plugins.invalidPng`, rejects symlinks on Unix with `host.plugins.symlinkRejected`).
6. `remove_plugin_deletes_dir_and_state_entry_and_rejects_traversal_id`.

- [ ] **Step 2: Run Cargo tests to verify failure**

Run: `cd apps/desktop/src-tauri && RUSTUP_TOOLCHAIN=1.91.1 cargo test plugins`
Expected: FAIL (`plugins` module not defined)

- [ ] **Step 3: Implement `apps/desktop/src-tauri/src/plugins.rs` and wire into `src/lib.rs`**

Key implementation details in `plugins.rs`:
- Zero extra Cargo dependencies: self-contained FIPS 180-4 `sha256_hex(bytes: &[u8]) -> String` (~75 lines).
- Strict whitelist constant `ALLOWED_PACK_FILES: &[&str] = &["manifest.json", "logo.png", "logo-light.png", "logo-dark.png", "i18n/en.json", "i18n/zh-CN.json"]`.
- `validate_plugin_id(id: &str)` matching `^[a-z0-9][a-z0-9-]{1,38}$` + rejecting Windows reserved device names.
- `plugins_root_for_host()` matching Swift's `HostPlatformAdapter.userDataDirectory()/plugins` on macOS, Windows (`LOCALAPPDATA\AICleaner\plugins`), and Linux (`XDG_DATA_HOME/aicleaner/plugins` or `~/.local/share/aicleaner/plugins`), honoring `AI_CLEANER_HOME` when set (critical for isolated E2E tests!).
- Atomic staging: write files into `.staging/<id>-<nanos>/`, verify all digests/sizes/PNG headers, then replace `installed/<id>/` and atomically write `plugins-state.json` via temp file + rename.
- Official Registry URL pinned to `https://raw.githubusercontent.com/qiyuanjuzheng/ai-cleaner-plugins/main/registry.json` (overridable via `AI_CLEANER_PLUGIN_REGISTRY_URL` only in debug/test or verified HTTPS).
- Register `pub mod plugins;` and all 4 commands in `apps/desktop/src-tauri/src/lib.rs`'s `tauri::generate_handler!`.

- [ ] **Step 4: Run Cargo tests to verify pass**

Run: `cd apps/desktop/src-tauri && RUSTUP_TOOLCHAIN=1.91.1 cargo test`
Expected: All Cargo tests PASS (existing 25 + new 6+ plugin tests).

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src-tauri/src/plugins.rs apps/desktop/src-tauri/src/lib.rs
git commit -m "feat(host): implement Rust plugin registry fetcher, SHA-256 installer, and local importer"
```

---

### Task 6: Frontend Dynamic Plugin Branding, Locale Injection, Host Bridge & i18n Copy

**Files:**
- Create: `apps/desktop/src/lib/pluginHost.ts`
- Modify: `apps/desktop/src/lib/theme.ts`
- Modify: `apps/desktop/src/components/ClientLogo.tsx`
- Modify: `apps/desktop/src/i18n/dtoLocalizers.ts`
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`
- Modify: `apps/desktop/src/i18n/messages/en.ts`
- Test: `apps/desktop/src/i18n/dtoLocalizers.test.ts`
- Test: `apps/desktop/src/lib/theme.test.ts`

**Interfaces:**
- Consumes: `InstalledPluginDTO` from `apps/desktop/src/rpc/types.ts`
- Produces:
  - `pluginHost.ts`: `fetchPluginRegistry(forceRefresh?)`, `installRegistryPlugin(pluginId)`, `importLocalPlugin(sourcePath)`, `removeInstalledPlugin(pluginId)`, `pickLocalPluginPath()`
  - `theme.ts`: `setPluginBrandingCatalog(plugins: InstalledPluginDTO[])`, updated `clientAccentById(clientId)` & `resolveClientLogoSrc(clientId, effectiveTheme)`
  - `dtoLocalizers.ts`: `setPluginLocaleCatalog(plugins: InstalledPluginDTO[])` resolving external plugin profile description, protectedSummary, rule displayName/explanation, and install entry names cleanly in both `zh-CN` and `en`.

- [ ] **Step 1: Write failing Vitest tests for dynamic branding and plugin i18n**

Add tests in `apps/desktop/src/i18n/dtoLocalizers.test.ts` and `apps/desktop/src/lib/theme.test.ts`:
- `setPluginLocaleCatalog([acmePlugin])` causes `localizeProfileDescription('acme-ai', ..., 'en')`, `localizeItem(acmeItem, enTranslator)`, and `localizeUninstallEntryName('acme-app', ..., 'en')` to return the plugin's English copy with zero CJK characters.
- `setPluginBrandingCatalog([acmePlugin])` returns `acmePlugin.logoLightDataUrl` / `logoDarkDataUrl` / `logoDataUrl` from `resolveClientLogoSrc('acme-ai', 'dark')` and returns validated `accentColor` (while falling back to `var(--client-accent-custom)` for invalid strings like `"javascript:alert(1)"` or `"red"`).

- [ ] **Step 2: Run Vitest to verify failure**

Run: `cd apps/desktop && npx vitest run src/i18n/dtoLocalizers.test.ts src/lib/theme.test.ts`
Expected: FAIL (`setPluginLocaleCatalog` / `setPluginBrandingCatalog` not exported)

- [ ] **Step 3: Implement `pluginHost.ts`, `theme.ts`, `ClientLogo.tsx`, `dtoLocalizers.ts`, and bilingual messages**

- `theme.ts`: Validate `accentColor` strictly against `/^#[0-9A-Fa-f]{6}$/`; validate `logoDataUrl` starts with `'data:image/png;base64,'`; keep all built-in tokens untouched.
- `dtoLocalizers.ts`: Check `EN_PROFILE_COPY` / `EN_RULE_COPY` / `EN_INSTALL_ENTRY_NAMES` first, then fall back to the runtime `pluginLocales` map populated by `setPluginLocaleCatalog`.
- `messages/zh-CN.ts` & `messages/en.ts`: Add all typed `MessageKey` entries for `plugins.*`, `plugin.error.*`, `host.plugins.*`, trust badges, permission modal, and offline cache banner.

- [ ] **Step 4: Run Vitest & typecheck to verify pass**

Run: `cd apps/desktop && npm run typecheck && npx vitest run src/i18n/dtoLocalizers.test.ts src/lib/theme.test.ts src/styles/no-raw-colors.test.ts`
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/lib/pluginHost.ts apps/desktop/src/lib/theme.ts apps/desktop/src/components/ClientLogo.tsx apps/desktop/src/i18n/dtoLocalizers.ts apps/desktop/src/i18n/messages/zh-CN.ts apps/desktop/src/i18n/messages/en.ts apps/desktop/src/i18n/dtoLocalizers.test.ts apps/desktop/src/lib/theme.test.ts
git commit -m "feat(ui): add dynamic plugin branding, locale injection, and Tauri plugin host bridge"
```

---

### Task 7: Desktop `PluginsView` UI & Sidebar Integration

**Files:**
- Create: `apps/desktop/src/views/PluginsView.tsx`
- Create: `apps/desktop/src/views/PluginsView.css`
- Modify: `apps/desktop/src/components/Sidebar.tsx`
- Modify: `apps/desktop/src/App.tsx`
- Test: `apps/desktop/src/views/PluginsView.test.tsx`
- Modify: `apps/desktop/src/i18n/bilingualViews.test.tsx`

**Interfaces:**
- Consumes: `client.pluginsList/setEnabled/reload`, `pluginHost.*`, `setPluginBrandingCatalog`, `setPluginLocaleCatalog`, `useI18n()`
- Produces: Sidebar route `{ kind: 'plugins' }` rendering `PluginsView` with Installed & Community Registry tabs, local import, permission confirmation modal, and dropped-rule diagnostics.

- [ ] **Step 1: Write failing component & bilingual tests**

Create `apps/desktop/src/views/PluginsView.test.tsx` testing:
1. Renders installed plugins with trust badges (`officialRegistry` / `localUnverified` / `tampered`), toggles enable/disable (`onToggleEnabled`), opens dropped-rule diagnostics.
2. Switches to Community Registry tab, filters by search query, opens permission preview modal before calling `onInstallFromRegistry`, and shows offline cache notice when `fromCache === true`.
3. Triggers local import flow (`onImportLocal`).

Extend `apps/desktop/src/i18n/bilingualViews.test.tsx` to render `PluginsView` in `en` locale and assert zero residual CJK characters (`!/[\u4e00-\u9fff]/`).

- [ ] **Step 2: Run Vitest to verify failure**

Run: `cd apps/desktop && npx vitest run src/views/PluginsView.test.tsx src/i18n/bilingualViews.test.tsx`
Expected: FAIL (`PluginsView` not found)

- [ ] **Step 3: Implement `PluginsView.tsx`, `PluginsView.css`, and wire `Sidebar.tsx` + `App.tsx`**

- `PluginsView.css`: Strictly use semantic CSS tokens from `tokens.css` (`var(--bg-surface)`, `var(--border-subtle)`, `var(--text-primary)`, `color-mix(...)`, zero raw hex/rgb/hsl literals), responsive at `1020×660`.
- `PluginsView.tsx`: Clean Installed / Community Registry tabs, search input, OS compatibility badge, permission confirmation dialog before install, local folder/file import button, diagnostics expandable list, remove confirmation.
- `Sidebar.tsx` & `App.tsx`:
  - Add `{ kind: 'plugins' }` to `SidebarSelection` and sidebar utility footer.
  - On startup (after handshake) and after any plugin mutation, load `plugins.list`, call `setPluginBrandingCatalog(plugins)` + `setPluginLocaleCatalog(plugins)`, and if a removed/disabled plugin client was currently selected in the sidebar, smoothly switch `sidebarSelection` back to `{ kind: 'allClients' }`.

- [ ] **Step 4: Run full frontend test suite, layout/color gates, and production build**

Run: `cd apps/desktop && npm run typecheck && npm test && npm run build`
Expected: All Vitest files PASS (including `no-raw-colors.test.ts`, `layout.test.ts`, `bilingualViews.test.tsx`), production build succeeds.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/views/PluginsView.tsx apps/desktop/src/views/PluginsView.css apps/desktop/src/views/PluginsView.test.tsx apps/desktop/src/components/Sidebar.tsx apps/desktop/src/App.tsx apps/desktop/src/i18n/bilingualViews.test.tsx
git commit -m "feat(ui): add PluginsView with Installed/Community tabs and sidebar integration"
```

---

### Task 8: Community Registry CI Workflow Template & Real-Sidecar E2E Verification

**Files:**
- Create: `community-plugins/workflows/validate-and-publish.yml`
- Create: `community-plugins/README.md`
- Create: `apps/desktop/e2e/plugins.spec.ts`

**Interfaces:**
- End-to-end verification against real compiled `aicleaner-core` in isolated `AI_CLEANER_HOME`.

- [ ] **Step 1: Add community registry CI template and authoring guide**

- `community-plugins/workflows/validate-and-publish.yml`: Runs `python3 scripts/validate-client-pack.py plugins/` on PRs; on push to `main`, builds `registry.json` with `--build-registry` and publishes via GitHub Pages / artifact.
- `community-plugins/README.md`: Concise contributor guide explaining pack layout, placeholders, trust tiers, and local testing via "Import Local Plugin".

- [ ] **Step 2: Write Playwright E2E test `apps/desktop/e2e/plugins.spec.ts`**

Test flow against real `aicleaner-core` in isolated `AI_CLEANER_HOME`:
1. Stage `sample-ai-client` into `<AI_CLEANER_HOME>/.../plugins/installed/sample-ai-client/` and create dummy cache file in `<AI_CLEANER_HOME>/Library/Caches/SampleAI/cache.bin` (or OS-equivalent).
2. Launch app, verify `Plugins` view displays `Sample AI` with `localUnverified` badge.
3. Trigger scan, verify `Sample AI` appears in sidebar with `cache.bin`, select and preview Trash cleanup, toggle plugin off, rescan and verify `Sample AI` disappears.

- [ ] **Step 3: Run complete repository verification suite**

Run every required CI gate:
```bash
python3 scripts/generate-built-in-rules.py --check
python3 -m unittest scripts/test_validate_client_pack.py -v
python3 scripts/validate-client-pack.py community-plugins/examples/sample-ai-client
TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift test --disable-sandbox --skip "testSidecarRecyclesThroughTheNativeAdapter|testSystemTrashPerformerUsesRealMacOSTrashOnIsolatedTempFile"
TMPDIR=/tmp CLANG_MODULE_CACHE_PATH=/tmp/aicl-clang-cache swift build --disable-sandbox --product aicleaner-core
cd apps/desktop && npm run typecheck && npm test && npm run build
cd apps/desktop/src-tauri && RUSTUP_TOOLCHAIN=1.91.1 cargo test
cd apps/desktop && npm run test:e2e -- e2e/plugins.spec.ts
```
Expected: All checks PASS with 0 failures.

- [ ] **Step 4: Commit**

```bash
git add community-plugins/workflows/validate-and-publish.yml community-plugins/README.md apps/desktop/e2e/plugins.spec.ts
git commit -m "feat(plugins): add community CI workflow template and real-sidecar E2E tests"
```
