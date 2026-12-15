# Skills & MCP Inventory (M1: Read-Only Discovery) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build M1 of the Skills & MCP Inventory subsystem — cross-platform manifest-driven `inventory` source declarations, three-gate source validation, read-only Skill scanning with one-level `readlink`, link-count reclaimable sizing, child-symlink-aware content hashing, `.skill-lock.json` detection, dependency-aware dedupe grouping, `inventory.list` + `inventory.resolvePath` JSON-RPC methods, and the read-only `InventoryView` Skill tab with zero deletion risk and zero changes to `SafetyGuard`.

**Architecture:** Built-in client manifests (`clients/<id>/manifest.json`) and third-party Client Packs share a new optional `inventory` manifest field compiled/loaded into `InventorySourceCatalog`. A new `Sources/AICleanerCore/Inventory/` module scans declared `skillsRoot` directories via new single-level `readLink` and `linkCount` platform primitives, groups mounts/copies with dependency and lockfile protection, and serves snapshots through `SidecarServer` (`inventory.list`, `inventory.resolvePath`) to a virtualized React `InventoryView` wired into `Sidebar` and `App`.

**Tech Stack:** Swift 6 (`AICleanerCore`, `AICleanerSidecar`, `CPlatformSupport`), Rust / Tauri 2 (`apps/desktop/src-tauri`), React 19 + TypeScript + Vite + Vitest + `@tanstack/react-virtual` (`apps/desktop/src`), Python 3 (`jsonschema==4.23.0`) codegen & validator, Playwright E2E.

**Spec:** [docs/superpowers/specs/2026-12-04-skills-mcp-inventory-design.md](../specs/2026-12-04-skills-mcp-inventory-design.md)

## Global Constraints

- **Git workflow:** Work on branch `feat/skills-mcp-inventory-m1` branched from `dev`; PR base must target `dev` (never `main`).
- **M1 scope boundary:** Read-only only. Do NOT modify `SafetyGuard.swift` or add `inventory.preview` / `inventory.execute` / `.skillMount` (deferred to M1.5). Do NOT implement `MCPSConfigReader`, `MCPHealthEvaluator`, or `SkillDependencyChecker` (deferred to M2).
- **Zero new dependencies:** No new npm, SwiftPM, or Cargo packages.
- **No raw colors in CSS:** `apps/desktop/src/styles/no-raw-colors.test.ts` fails on hex/rgb/rgba/hsl literals; use semantic tokens (`var(--...)`, `color-mix(...)`).
- **Bilingual i18n:** Zero hardcoded UI strings in React; all copy in `zh-CN.ts` + `en.ts`; zero CJK characters in English mode (`bilingualViews.test.tsx`).
- **Minimum window:** No horizontal overflow or clipping at `1020×660`.
- **Protocol v1.0 sync:** Every new JSON-RPC method updates all four layers in sync (`protocol/rpc-v1.schema.json`, `SidecarServer.swift`, `sidecar.rs` `ALLOWED_METHODS`, `rpc/types.ts` + `rpc/client.ts`) plus `apps/desktop/e2e/sidecar-bridge.mjs`.
- **Never hand-edit generated files:** Always regenerate via `python3 scripts/generate-built-in-rules.py` and verify with `--check`.

---

## File Structure

### Created Files
- `Sources/AICleanerCore/Inventory/InventoryModels.swift` — Immutable value types for inventory declarations, sources, skill entities, mounts, unlinked mounts, dedupe groups, and snapshots.
- `Sources/AICleanerCore/Inventory/InventorySourceCatalog.swift` — Merges built-in (`EmbeddedBuiltInRules.inventory`) + enabled plugin declarations, applies the 3-gate validator, outputs accepted + rejected sources.
- `Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift` — One-level `skillsRoot` enumeration, `readLink` classification, 4 KiB `SKILL.md` frontmatter parser, child-symlink-aware SHA-256 + `linkCount` sizing, `~/.agents/.skill-lock.json` reader.
- `Sources/AICleanerCore/Inventory/SkillDedupePlanner.swift` — Entity/mount grouping, keep rules (`keepAgents` / `keepLatest` / `keepOldest`), dependent-mount override, `managedByLock` protection, `removable` flag computation.
- `protocol/inventory-v1.schema.json` — JSON Schema for `inventory.list` and `inventory.resolvePath` response DTOs.
- `apps/desktop/src/views/InventoryView.tsx` & `InventoryView.css` — Read-only Skills & MCP view (M1 Skill tab, summary bar, client/status/search filters, virtualized list, right-side detail panel, rejected sources banner).
- `Tests/AICleanerCoreTests/PlatformLinkTests.swift`
- `Tests/AICleanerCoreTests/InventorySourceCatalogTests.swift`
- `Tests/AICleanerCoreTests/SkillInventoryScannerTests.swift`
- `Tests/AICleanerCoreTests/SkillDedupePlannerTests.swift`
- `apps/desktop/src/views/InventoryView.test.tsx`

### Modified Files
- `Sources/CPlatformSupport/include/CPlatformSupport.h`, `platform_posix.c`, `platform_windows.c`
- `Sources/AICleanerCore/Platform/PlatformAdapter.swift`, `HostPlatformAdapter.swift`
- `protocol/client-pack-v1.schema.json`, `protocol/rpc-v1.schema.json`, `protocol/fixtures/rpc-v1-samples.json`
- `scripts/generate-built-in-rules.py`, `scripts/validate-client-pack.py`
- `clients/<id>/manifest.json` (verified inventory declarations) + regenerated `Sources/AICleanerCore/Rules/EmbeddedBuiltInRules.swift`
- `Sources/AICleanerCore/Plugins/ClientPackModels.swift`, `ClientPackLoader.swift`
- `Sources/AICleanerSidecar/RPCWire.swift`, `SidecarServer.swift`
- `apps/desktop/src-tauri/src/sidecar.rs`, `apps/desktop/src-tauri/src/lib.rs`
- `apps/desktop/src/rpc/types.ts`, `apps/desktop/src/rpc/client.ts`, `apps/desktop/src/rpc/protocol.test.ts`
- `apps/desktop/src/i18n/messages/zh-CN.ts`, `en.ts`, `apps/desktop/src/i18n/dtoLocalizers.ts`, `apps/desktop/src/i18n/bilingualViews.test.tsx`
- `apps/desktop/src/components/Sidebar.tsx`, `Sidebar.test.tsx`, `apps/desktop/src/App.tsx`
- `apps/desktop/e2e/sidecar-bridge.mjs`, `apps/desktop/e2e/desktop.e2e.spec.ts`
- `Tests/AICleanerCoreTests/ClientPackLoaderTests.swift`, `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`
- `docs/rules/client-pack-capabilities.md`, `AGENTS.md`

---

### Task 1: Platform Layer (`aicl_read_link` + `link_count`)

**Files:**
- Modify: `Sources/CPlatformSupport/include/CPlatformSupport.h:44-82`
- Modify: `Sources/CPlatformSupport/platform_posix.c:60-130,190-210`
- Modify: `Sources/CPlatformSupport/platform_windows.c:205-245`
- Modify: `Sources/AICleanerCore/Platform/PlatformAdapter.swift:89-150,240-320,455-540`
- Modify: `Sources/AICleanerCore/Platform/HostPlatformAdapter.swift:115-215`
- Create: `Tests/AICleanerCoreTests/PlatformLinkTests.swift`

**Interfaces:**
- Produces:
  - C: `aicl_file_identity_t.has_link_count: bool`, `aicl_file_identity_t.link_count: uint32_t`, `int32_t aicl_read_link(const char *utf8_path, char *out_buf, size_t out_cap)` (returns byte length >= 0 on success, -1 on error/non-link)
  - Swift: `FileIdentity.linkCount: UInt32?` (default `nil` in `init` so existing call sites stay source-compatible)
  - Swift: `PlatformAdapter.readLink(at url: URL) -> String?` (default implementation returns `nil`; implemented on `HostPlatformAdapter` and forwarded by `SandboxPlatformAdapter`)

- [ ] **Step 1: Write the failing Swift tests in `Tests/AICleanerCoreTests/PlatformLinkTests.swift`**

```swift
import AICleanerCore
import Foundation
import XCTest

final class PlatformLinkTests: XCTestCase {
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "PlatformLinkTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
    }

    func testReadLinkReturnsSingleHopRelativeTarget() throws {
        let target = try sandbox.createDirectory(relativeToHome: ".agents/skills/demo")
        let skillsDir = try sandbox.createDirectory(relativeToHome: ".claude/skills")
        let link1 = skillsDir.appendingPathComponent("demo")
        try FileManager.default.createSymbolicLink(atPath: link1.path, withDestinationPath: "../../.agents/skills/demo")

        // Second link pointing to the first link (2-hop chain)
        let otherDir = try sandbox.createDirectory(relativeToHome: ".trae/skills")
        let link2 = otherDir.appendingPathComponent("demo")
        try FileManager.default.createSymbolicLink(atPath: link2.path, withDestinationPath: "../../.claude/skills/demo")

        let adapter = HostPlatformAdapter.shared
        XCTAssertEqual(adapter.readLink(at: link1), "../../.agents/skills/demo")
        XCTAssertEqual(adapter.readLink(at: link2), "../../.claude/skills/demo")
        XCTAssertNil(adapter.readLink(at: target))
    }

    func testIdentityReportsLinkCountForHardLinkedFiles() throws {
        let fileA = try sandbox.createFile(relativeToHome: "a.txt", byteCount: 32)
        let fileB = sandbox.homeURL.appendingPathComponent("b.txt")
        let adapter = HostPlatformAdapter.shared

        let idSingle = try adapter.identity(at: fileA)
        XCTAssertEqual(idSingle.linkCount, 1)

        try FileManager.default.linkItem(at: fileA, to: fileB)
        let idLinked = try adapter.identity(at: fileA)
        XCTAssertEqual(idLinked.linkCount, 2)
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter PlatformLinkTests`
Expected: FAIL to compile (`value of type 'HostPlatformAdapter' has no member 'readLink'`, `value of type 'FileIdentity' has no member 'linkCount'`).

- [ ] **Step 3: Implement C shim additions (`CPlatformSupport.h`, `platform_posix.c`, `platform_windows.c`)**

1. In `Sources/CPlatformSupport/include/CPlatformSupport.h`:
   - Add `bool has_link_count; uint32_t link_count;` to `aicl_file_identity_t` right before `int32_t error_code;`.
   - Declare `int32_t aicl_read_link(const char *utf8_path, char *out_buf, size_t out_cap);` right after `aicl_resolve_real_path`.
2. In `Sources/CPlatformSupport/platform_posix.c`:
   - In `statx` path: include `STATX_NLINK` in mask, set `out->has_link_count = true; out->link_count = (uint32_t)stx.stx_nlink;`.
   - In `lstat` path: set `out->has_link_count = true; out->link_count = (uint32_t)st.st_nlink;`.
   - Implement `aicl_read_link`: call `readlink(utf8_path, out_buf, out_cap - 1)`; if `n < 0 || (size_t)n >= out_cap` return `-1`; NUL-terminate `out_buf[n] = '\0'`; return `(int32_t)n`.
3. In `Sources/CPlatformSupport/platform_windows.c`:
   - In `aicl_file_identity`: always query `BY_HANDLE_FILE_INFORMATION` (or `FileStandardInfo` via `GetFileInformationByHandleEx`) to populate `out->has_link_count = true; out->link_count = (uint32_t)bhfi.nNumberOfLinks;`.
   - Implement `aicl_read_link`: open with `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`, issue `DeviceIoControl(..., FSCTL_GET_REPARSE_POINT, ...)`, extract `SubstituteName` for `IO_REPARSE_TAG_SYMLINK` / `IO_REPARSE_TAG_MOUNT_POINT`, strip `\??\` prefix, convert UTF-16 to UTF-8 via `WideCharToMultiByte`.

- [ ] **Step 4: Expose `linkCount` and `readLink(at:)` in Swift (`PlatformAdapter.swift`, `HostPlatformAdapter.swift`)**

1. Add `public let linkCount: UInt32?` to `FileIdentity` (default `nil` in `init`).
2. Add `func readLink(at url: URL) -> String?` to `PlatformAdapter` with default `public func readLink(at url: URL) -> String? { nil }`, and forward it in `SandboxPlatformAdapter`.
3. In `HostPlatformAdapter.identity(at:)`: pass `linkCount: info.has_link_count ? info.link_count : nil`.
4. In `HostPlatformAdapter.readLink(at:)`: allocate `[CChar](repeating: 0, count: Self.pathCapacity)`, call `aicl_read_link`, return decoded `String` when `len > 0` else `nil`.

- [ ] **Step 5: Run tests and commit**

Run: `swift test --filter PlatformLinkTests && swift test --filter PlatformAdapterTests`
Expected: PASS.

```bash
git add Sources/CPlatformSupport Sources/AICleanerCore/Platform Tests/AICleanerCoreTests/PlatformLinkTests.swift
git commit -m "feat(platform): add single-hop readLink and file linkCount primitives"
```

---

### Task 2: Client Pack Schema, Validator, Codegen & Initial Built-In `inventory` Declarations

**Files:**
- Modify: `protocol/client-pack-v1.schema.json`
- Modify: `scripts/generate-built-in-rules.py`
- Modify: `scripts/validate-client-pack.py`
- Modify: `clients/{claude-code,cursor,copilot,codex,gemini-antigravity,opencode,lingma,pi,qoder,trae,workbuddy,doubao,claude-desktop}/manifest.json`
- Regenerate: `Sources/AICleanerCore/Rules/EmbeddedBuiltInRules.swift`
- Modify: `docs/rules/client-pack-capabilities.md`, `AGENTS.md`

**Interfaces:**
- Produces:
  - `protocol/client-pack-v1.schema.json`: optional root `inventory` object `{ macos?: InventorySource[], windows?: InventorySource[], linux?: InventorySource[] }` where each item is either `{ kind: "skillsRoot", path }` or `{ kind: "mcpConfig", path, format: "json"|"jsonc"|"toml", servers: string[] }`.
  - `EmbeddedBuiltInRules.inventory`: JSON array of compiled built-in inventory entries (`clientId`, `platform`, `kind`, `root`, `relativePath`, `format?`, `servers?`) including the standalone `agents` (`{home}/.agents/skills`) shared library entry.

- [ ] **Step 1: Add `inventory` schema definition to `protocol/client-pack-v1.schema.json`**

Add `"inventory": { "$ref": "#/$defs/inventoryByPlatform" }` to root `properties`, and add `$defs/inventoryByPlatform` + `$defs/inventorySource`:
- `inventoryByPlatform`: `additionalProperties: false`, optional `macos`, `windows`, `linux` arrays (max 16 items each).
- `inventorySource`: `oneOf`:
  - `skillsRoot`: `required: ["kind", "path"]`, `additionalProperties: false`, `kind: { const: "skillsRoot" }`, `path: { type: "string", minLength: 4, maxLength: 260 }`.
  - `mcpConfig`: `required: ["kind", "path", "format", "servers"]`, `additionalProperties: false`, `kind: { const: "mcpConfig" }`, `path`, `format: { enum: ["json", "jsonc", "toml"] }`, `servers: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", pattern: "^[A-Za-z0-9_-]+(\\.([A-Za-z0-9_-]+|\\*))*$" } }`.

- [ ] **Step 2: Update `scripts/generate-built-in-rules.py` and `scripts/validate-client-pack.py`**

1. In `scripts/generate-built-in-rules.py`:
   - Add `validate_inventory_entry(entry, platform)`:
     - Calls `root, relative_path = split_path(entry["path"], platform)` and rejects any `*` wildcard in `relative_path`.
     - If `kind == "skillsRoot"`: last path component lowercased must equal `"skills"`.
     - If `kind == "mcpConfig"`: extension must match `format` (`.json` for `json`, `.json`/`.jsonc` for `jsonc`, `.toml` for `toml`), and lowercased filename must not be in credential/database blocklist (`auth.json`, `credentials.json`, `.env`, `.db`, `.sqlite`, etc.).
   - Compile all built-in `inventory` declarations plus the built-in shared library `{ "clientId": "agents", "platform": p, "kind": "skillsRoot", "root": "home", "relativePath": ".agents/skills" }` (for `macos`, `windows`, `linux`) into `EmbeddedBuiltInRules.inventory`.
2. In `scripts/validate-client-pack.py`:
   - Run the same `validate_inventory_entry` checks on third-party packs (both `client` and `extension` kinds).

- [ ] **Step 3: Populate verified `inventory` declarations in built-in `clients/<id>/manifest.json`**

Add `inventory` only for the verified paths in spec §2.1 (registered multi-platform paths on their registered platforms; macOS-observed paths on `macos` only; zero guessed paths).

- [ ] **Step 4: Regenerate built-in rules, run validation tests, and update docs**

Run:
```bash
python3 scripts/generate-built-in-rules.py
python3 scripts/generate-built-in-rules.py --check
python3 scripts/test_validate_client_pack.py
```
Expected: All PASS.

Update `docs/rules/client-pack-capabilities.md` (add `inventory` row to the field table) and `AGENTS.md` §4 (note `inventory` declarations).

- [ ] **Step 5: Commit**

```bash
git add protocol/client-pack-v1.schema.json scripts/generate-built-in-rules.py scripts/validate-client-pack.py clients/ Sources/AICleanerCore/Rules/EmbeddedBuiltInRules.swift docs/rules/client-pack-capabilities.md AGENTS.md
git commit -m "feat(rules): add manifest inventory source declarations and codegen"
```

---

### Task 3: `ClientPackLoader` & `ClientPackModels` Support for `inventory`

**Files:**
- Modify: `Sources/AICleanerCore/Plugins/ClientPackModels.swift`
- Modify: `Sources/AICleanerCore/Plugins/ClientPackLoader.swift`
- Modify: `Tests/AICleanerCoreTests/ClientPackLoaderTests.swift`

**Interfaces:**
- Produces:
  - `public struct DeclaredInventorySource: Codable, Equatable, Hashable, Sendable` (`kind: InventorySourceKind`, `path: String`, `format: MCPConfigFormat?`, `servers: [String]?`)
  - `InstalledPluginSnapshot.inventorySources: [DeclaredInventorySource]` (filtered to current host platform; default `[]`)
  - `LoadedPluginCatalog` exposes active plugin inventory declarations alongside `mergedProfiles`.

- [ ] **Step 1: Write failing loader tests in `Tests/AICleanerCoreTests/ClientPackLoaderTests.swift`**

Add tests verifying:
1. A `client` pack declaring valid `inventory` for the host platform loads with status `.active` and populates `snapshot.inventorySources`.
2. An `extension` pack declaring `inventory` loads and maps its sources to `extendsClientId`.
3. A pack with an invalid `inventory` path (wildcard `*` or `..` or mismatched `format` extension) fails validation cleanly.

- [ ] **Step 2: Run test to verify failure**

Run: `swift test --filter ClientPackLoaderTests`
Expected: FAIL.

- [ ] **Step 3: Implement `DeclaredInventorySource` decoding in `ClientPackModels.swift` and `ClientPackLoader.swift`**

- Add `InventorySourceKind` (`skillsRoot`, `mcpConfig`), `MCPConfigFormat` (`json`, `jsonc`, `toml`), and `DeclaredInventorySource` to `ClientPackModels.swift`.
- Add `case inventory` to `RawManifest.CodingKeys` in `ClientPackLoader.swift`; decode `[String: [DeclaredInventorySource]]` when present; validate platform keys (`macos`, `windows`, `linux`), max 16 entries per platform, non-empty `servers` regex for `mcpConfig`, no `format`/`servers` on `skillsRoot`.
- Attach current-platform `inventorySources` to `InstalledPluginSnapshot` and `LoadedPluginCatalog`.

- [ ] **Step 4: Run tests and commit**

Run: `swift test --filter ClientPackLoaderTests`
Expected: PASS.

```bash
git add Sources/AICleanerCore/Plugins Tests/AICleanerCoreTests/ClientPackLoaderTests.swift
git commit -m "feat(plugins): decode and validate inventory declarations in ClientPackLoader"
```

---

### Task 4: `InventoryModels` & `InventorySourceCatalog` (Three-Gate Validator)

**Files:**
- Create: `Sources/AICleanerCore/Inventory/InventoryModels.swift`
- Create: `Sources/AICleanerCore/Inventory/InventorySourceCatalog.swift`
- Create: `Tests/AICleanerCoreTests/InventorySourceCatalogTests.swift`

**Interfaces:**
- Produces:
  - `InventoryTrustTier`: `.builtIn`, `.officialRegistry`, `.localUnverified`
  - `InventorySourceStatus`: `.ok`, `.empty`, `.unreadable`, `.parseError`
  - `ResolvedInventorySource`: `sourceID`, `clientID`, `kind`, `url`, `format?`, `servers`, `trust`, `allowsCleanup`
  - `RejectedInventorySource`: `clientID`, `kind`, `rawPath`, `reason`, `reasonMessage: LocalizedMessage`
  - `InventorySourceCatalog.resolve(platform:safetyGuard:disabledBuiltInIDs:plugins:) -> (accepted: [ResolvedInventorySource], rejected: [RejectedInventorySource])`

- [ ] **Step 1: Write failing tests in `Tests/AICleanerCoreTests/InventorySourceCatalogTests.swift`**

Cover:
1. Gate 1 (structure): rejects wrong-platform placeholder (`{appSupport}` on Linux), `..`, and `*` wildcard.
2. Gate 2 (naming): rejects `skillsRoot` whose last component is not `skills` (case-insensitive); rejects `mcpConfig` with mismatched extension or credential filename (`auth.json`, `.env`); **accepts** non-`mcp` built-in configs (`.claude.json`, `config.toml`, `opencode.json`, `claude_desktop_config.json`).
3. Gate 3 (location & node kind): rejects `{home}/.ssh/skills` via `SafetyGuard.validateBuiltInContainer`; rejects a `skillsRoot` that was replaced on disk by a symlink (via `platform.identity(at:)`).
4. Trust & enablement: `localUnverified` sets `allowsCleanup = false`; disabled built-in clients and disabled plugins are omitted; rejected sources appear in `rejected` with structured `LocalizedMessage`.

- [ ] **Step 2: Run test to verify failure**

Run: `swift test --filter InventorySourceCatalogTests`
Expected: FAIL.

- [ ] **Step 3: Implement `InventoryModels.swift` and `InventorySourceCatalog.swift`**

- Define all M1 data models (`InventorySnapshot`, `SkillEntity`, `SkillMount`, `UnlinkedSkillMount`, `UnlinkedMountKind` (`dangling`, `unresolved`), `SkillDedupeGroup`, `SkillDedupeGroupKind` (`sharedMounts`, `duplicateCopies`, `nameCollision`, `standalone`), `SkillKeepRule` (`keepAgents`, `keepLatest`, `keepOldest`), `ResolvedInventorySource`, `RejectedInventorySource`).
- Implement `InventorySourceCatalog` decoding `EmbeddedBuiltInRules.inventory`, merging enabled plugin `inventorySources`, running the 3 gates (explicitly NOT calling `SafetyGuard.validateEntry` on `mcpConfig`), and deduplicating identical normalized paths.

- [ ] **Step 4: Run tests and commit**

Run: `swift test --filter InventorySourceCatalogTests`
Expected: PASS.

```bash
git add Sources/AICleanerCore/Inventory/InventoryModels.swift Sources/AICleanerCore/Inventory/InventorySourceCatalog.swift Tests/AICleanerCoreTests/InventorySourceCatalogTests.swift
git commit -m "feat(inventory): add inventory models and three-gate source catalog"
```

---

### Task 5: `SkillInventoryScanner` (Enumeration, Frontmatter, Child-Symlink Hash, `.skill-lock.json`)

**Files:**
- Create: `Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift`
- Create: `Tests/AICleanerCoreTests/SkillInventoryScannerTests.swift`

**Interfaces:**
- Consumes: `PlatformAdapter` (`contentsOfDirectory`, `identity`, `readLink`, `openReadOnlyRegularFile`), `CoreSHA256`, `ResolvedInventorySource`
- Produces: `SkillInventoryScanner.scan(sources:platform:isCancelled:) -> SkillScanOutput` (`entities: [SkillEntity]`, `unlinkedMounts: [UnlinkedSkillMount]`, `sourceStatuses: [String: InventorySourceStatus]`)

- [ ] **Step 1: Write failing tests in `Tests/AICleanerCoreTests/SkillInventoryScannerTests.swift`**

Cover:
1. Direct-children-only enumeration; skips regular files like `.DS_Store`.
2. Real directory creates a `SkillEntity` with `entityKey = (volumeID, fileID)` and parses `SKILL.md` frontmatter (`name`, `description`, `version`, capped at 4 KiB; falls back to dir name).
3. One-level relative symlink resolving to a real dir attaches as a `SkillMount` with exact `targetPath`; missing target yields `UnlinkedSkillMount(kind: .dangling)`; 2-hop symlink chain yields `UnlinkedSkillMount(kind: .unresolved)`.
4. Content hash includes both regular files and child symlinks' `readLink` targets (two copies differing only in an internal child symlink produce different `contentHash`).
5. `reclaimableBytes` vs `sharedBytes` via `linkCount` (hard-linked file counted in `sharedBytes`, not `reclaimableBytes`).
6. `~/.agents/.skill-lock.json` marks matching entities under `~/.agents/skills` as `managedByLock = true`.

- [ ] **Step 2: Run test to verify failure**

Run: `swift test --filter SkillInventoryScannerTests`
Expected: FAIL.

- [ ] **Step 3: Implement `SkillInventoryScanner.swift`**

- Read `~/.agents/.skill-lock.json` best-effort (`skills` object keys) using `openReadOnlyRegularFile`.
- Walk each accepted `skillsRoot` one level deep. Classify via `platform.identity(at:)`:
  - `.directory` → real entity.
  - `.symlink` / `.reparsePoint` → call `platform.readLink(at:)`, resolve relative target against parent directory, inspect target with `platform.identity(at:)` (if target itself is symlink/reparse or ancestor contains symlink → `.unresolved`; if missing → `.dangling`; if `.directory` → attach as `SkillMount`).
- Cache `(sizeBytes, reclaimableBytes, sharedBytes, fileCount, contentHash)` per `(volumeID, fileID, modifiedTimestamp)` within a single scan run so N mounts of the same entity compute once.
- Deterministic opaque `entryId` via `CoreSHA256.hexDigest` over `"skill|\(clientID)|\(normalizedPath)"` (never volatile fields).

- [ ] **Step 4: Run tests and commit**

Run: `swift test --filter SkillInventoryScannerTests`
Expected: PASS.

```bash
git add Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift Tests/AICleanerCoreTests/SkillInventoryScannerTests.swift
git commit -m "feat(inventory): implement read-only SkillInventoryScanner"
```

---

### Task 6: `SkillDedupePlanner` (Grouping, Keep Rules, Dependent-Mount & Lock Protection)

**Files:**
- Create: `Sources/AICleanerCore/Inventory/SkillDedupePlanner.swift`
- Create: `Tests/AICleanerCoreTests/SkillDedupePlannerTests.swift`

**Interfaces:**
- Consumes: `SkillScanOutput`, `ResolvedInventorySource`, `PlatformKind`
- Produces: `SkillDedupePlanner.plan(scan:sources:platform:keepRule:) -> InventorySnapshot` (computes `dependentMountCount`, `keepRule` selection, `switchedForDependents`, `managedByLock`, `removable`, and `groups`)

- [ ] **Step 1: Write failing tests in `Tests/AICleanerCoreTests/SkillDedupePlannerTests.swift`**

Cover:
1. Pure shared mounts (1 entity + N symlinks) → group kind `.sharedMounts`, zero removable items.
2. Duplicate copies (2 entities, same name + same `contentHash`) → `keepAgents` prefers `~/.agents/skills`, falls back to `keepLatest`, honors `keepOldest` and tie-breakers (mtime diff <= 1s).
3. Dependent-mount override: `.agents` copy has 0 dependents while `.claude` copy has 2 mounts pointing to it → auto-switches kept entity to `.claude` with `switchedForDependents = true`.
4. `managedByLock = true` entity never gets `removable = true`.
5. Same name + different `contentHash` → `.nameCollision`, zero removable items.
6. Dangling mount: `removable = true` on macOS/Linux when source `allowsCleanup == true`; `removable = false` on Windows and when source is `localUnverified`.

- [ ] **Step 2: Run test to verify failure**

Run: `swift test --filter SkillDedupePlannerTests`
Expected: FAIL.

- [ ] **Step 3: Implement `SkillDedupePlanner.swift`**

Implement grouping, dependent mount counting, keep-rule evaluation with dependent override, lockfile protection, and platform-aware `removable` calculation per spec §3.1–§3.6.

- [ ] **Step 4: Run tests and commit**

Run: `swift test --filter SkillDedupePlannerTests`
Expected: PASS.

```bash
git add Sources/AICleanerCore/Inventory/SkillDedupePlanner.swift Tests/AICleanerCoreTests/SkillDedupePlannerTests.swift
git commit -m "feat(inventory): implement SkillDedupePlanner with dependency and lock protection"
```

---

### Task 7: Protocol Schema, Sidecar RPC (`inventory.list`, `inventory.resolvePath`) & Rust Host

**Files:**
- Create: `protocol/inventory-v1.schema.json`
- Modify: `protocol/rpc-v1.schema.json`
- Modify: `protocol/fixtures/rpc-v1-samples.json`
- Modify: `Sources/AICleanerSidecar/RPCWire.swift`
- Modify: `Sources/AICleanerSidecar/SidecarServer.swift`
- Modify: `apps/desktop/src-tauri/src/sidecar.rs`
- Modify: `apps/desktop/src-tauri/src/lib.rs`
- Modify: `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`
- Modify: `apps/desktop/src/rpc/protocol.test.ts`

**Interfaces:**
- Produces:
  - JSON-RPC methods: `inventory.list` (`{}` → `{ revision, generatedAt, sources[], rejectedSources[], skillEntities[], unlinkedMounts[], mcpServers[] }`), `inventory.resolvePath` (`{ entryId }` → `{ path }`)
  - Rust `ALLOWED_METHODS`: 43 → 45
  - Tauri command: `reveal_inventory_item(entry_id: String) -> Result<(), InvokeError>`

- [ ] **Step 1: Update protocol schemas and fixtures**

1. Create `protocol/inventory-v1.schema.json` documenting the M1 response DTOs.
2. Update `protocol/rpc-v1.schema.json`: add `"inventory.list"` and `"inventory.resolvePath"` to `$defs/method/enum`, add `inventoryListParams` (`emptyParams`) and `inventoryResolvePathParams` (`{ entryId: minLength 1 }`, `additionalProperties: false`).
3. Add sample requests to `protocol/fixtures/rpc-v1-samples.json`.

- [ ] **Step 2: Implement `RPCWire` encoders and `SidecarServer` handlers**

1. Add `RPCWire.inventorySnapshot(_:)` in `Sources/AICleanerSidecar/RPCWire.swift`.
2. In `Sources/AICleanerSidecar/SidecarServer.swift`:
   - Store `private var inventorySnapshot: InventorySnapshot?` and `private var inventoryRevision: Int = 0` and `private var inventoryPathsByID: [String: String] = [:]`.
   - Handle `"inventory.list"`: validate empty params, run `InventorySourceCatalog` + `SkillInventoryScanner` + `SkillDedupePlanner` in a detached `.utility` Task, bump `inventoryRevision`, populate `inventoryPathsByID` (entities, mounts, unlinkedMounts), return `RPCWire.inventorySnapshot`.
   - Handle `"inventory.resolvePath"`: look up `entryId` in `inventoryPathsByID`; if missing throw `RPCError.invalidParams`; return `["path": .string(path)]`.

- [ ] **Step 3: Update Rust `ALLOWED_METHODS` and add `reveal_inventory_item` command**

1. In `apps/desktop/src-tauri/src/sidecar.rs`: add `"inventory.list"` and `"inventory.resolvePath"` to `ALLOWED_METHODS`; update unit test count assertion `43` → `45`.
2. In `apps/desktop/src-tauri/src/lib.rs`: add `#[tauri::command] async fn reveal_inventory_item(state, entry_id)` mirroring `reveal_scan_item` (`sidecar.request("inventory.resolvePath", json!({ "entryId": entry_id }))` → `validate_existing_path_from_core` → `reveal::reveal_in_file_manager`), and register it in `tauri::generate_handler!`.

- [ ] **Step 4: Add Swift & TS & Rust tests and verify**

1. Add `testInventoryListAndResolvePath` to `Tests/AICleanerSidecarTests/SidecarFlowTests.swift` (verifies `inventory.list` returns entities + unlinkedMounts + rejectedSources, `inventory.resolvePath` resolves valid ID and rejects unknown ID).
2. Add schema validation assertions in `apps/desktop/src/rpc/protocol.test.ts`.
3. Build sidecar and run all 3 test suites:
```bash
swift build --product aicleaner-core
swift test --filter SidecarFlowTests
cd apps/desktop && npx vitest run src/rpc/protocol.test.ts
cd src-tauri && cargo test
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add protocol/ Sources/AICleanerSidecar/ apps/desktop/src-tauri/ Tests/AICleanerSidecarTests/SidecarFlowTests.swift apps/desktop/src/rpc/protocol.test.ts
git commit -m "feat(rpc): add inventory.list, inventory.resolvePath and reveal_inventory_item"
```

---

### Task 8: Frontend RPC Client, i18n Messages & E2E Bridge

**Files:**
- Modify: `apps/desktop/src/rpc/types.ts`
- Modify: `apps/desktop/src/rpc/client.ts`
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`
- Modify: `apps/desktop/src/i18n/messages/en.ts`
- Modify: `apps/desktop/src/i18n/dtoLocalizers.ts`
- Modify: `apps/desktop/e2e/sidecar-bridge.mjs`

**Interfaces:**
- Produces:
  - `SidebarSelection` adds `{ kind: 'inventory' }`
  - `CoreClient.listInventory(): Promise<InventoryListResponse>`
  - `CoreTransport.revealInventoryItem(entryId: string): Promise<void>` + `CoreClient.revealInventoryItem(entryId: string)`
  - Complete `inventory.*` message keys in `zh-CN.ts` and `en.ts`, plus rejected-source localized message keys in `dtoLocalizers.ts`.

- [ ] **Step 1: Add TypeScript DTOs and client methods**

1. In `apps/desktop/src/rpc/types.ts`: define `InventoryListResponse`, `InventorySourceDTO`, `RejectedInventorySourceDTO`, `SkillEntityDTO`, `SkillMountDTO`, `UnlinkedSkillMountDTO`, `MCPServerDTO`, and add `| { kind: 'inventory' }` to `SidebarSelection`.
2. In `apps/desktop/src/rpc/client.ts`: add `revealInventoryItem` on `CoreTransport` (Tauri invokes `reveal_inventory_item`, HTTP bridge posts `/reveal-inventory`) and `listInventory()` + `revealInventoryItem(entryId)` on `CoreClient`.
3. In `apps/desktop/e2e/sidecar-bridge.mjs`: add `'inventory.list'` and `'inventory.resolvePath'` to `ALLOWED_METHODS`, and handle `POST /reveal-inventory`.

- [ ] **Step 2: Add bilingual copy in `zh-CN.ts`, `en.ts`, and `dtoLocalizers.ts`**

Add all `sidebar.nav.inventory` and `inventory.*` keys (title, subtitle, refresh, summary labels, filters, empty states, group labels, shared-library label `"共享技能库"` / `"Shared Skills Library"`, lock-managed badge, dependent-switch badge, unverified-plugin badge, rejected-sources banner, copy/reveal action titles).

- [ ] **Step 3: Run typecheck and i18n unit tests**

Run: `cd apps/desktop && npm run typecheck && npx vitest run src/i18n/ src/rpc/`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add apps/desktop/src/rpc/ apps/desktop/src/i18n/ apps/desktop/e2e/sidecar-bridge.mjs
git commit -m "feat(desktop): wire inventory RPC client and bilingual i18n keys"
```

---

### Task 9: `InventoryView`, `Sidebar` & `App` Wiring

**Files:**
- Create: `apps/desktop/src/views/InventoryView.tsx`
- Create: `apps/desktop/src/views/InventoryView.css`
- Create: `apps/desktop/src/views/InventoryView.test.tsx`
- Modify: `apps/desktop/src/components/Sidebar.tsx`
- Modify: `apps/desktop/src/components/Sidebar.test.tsx`
- Modify: `apps/desktop/src/App.tsx`
- Modify: `apps/desktop/src/i18n/bilingualViews.test.tsx`

**Interfaces:**
- Produces:
  - `InventoryView` component (read-only M1 Skill tab: header + refresh button, summary bar, rejected-sources collapsible notice, status/client/search filters, `@tanstack/react-virtual` entity & unlinked-mount list, right-side detail panel showing mounts/copies/dependencies/lock status/reclaimable vs shared bytes + Reveal/Copy actions, M2 placeholder state for MCP tab).
  - Sidebar nav item `data-testid="nav-inventory"` placed before `nav-plugins` with `Blocks` icon and `--chart-4` accent.

- [ ] **Step 1: Write failing view tests in `apps/desktop/src/views/InventoryView.test.tsx`**

Cover:
1. Renders summary counts, entity rows with client chips (`ClientLogo`), and unlinked dangling/unresolved rows.
2. Filters by `all` / `duplicates` / `dangling`, by client, and by search text.
3. Selecting a duplicate group shows kept vs removable vs protected (dependents / `managedByLock`) breakdown and displays `sharedBytes` hint when > 0.
4. Rejected sources banner lists rejected source paths and localized reasons.
5. Clicking Reveal calls `onReveal(entryId)` (never passes a path); clicking Copy calls `onCopyPath`.
6. Zero deletion/cleanup action buttons in M1.

- [ ] **Step 2: Run test to verify failure**

Run: `cd apps/desktop && npx vitest run src/views/InventoryView.test.tsx`
Expected: FAIL (`Cannot find module './InventoryView'`).

- [ ] **Step 3: Implement `InventoryView.tsx` and `InventoryView.css`**

- Use only semantic tokens from `tokens.css` (zero raw hex/rgb/hsl).
- Animate only `transform` / `opacity`.
- Use React default text escaping for all disk-derived names/descriptions/paths (no `dangerouslySetInnerHTML`, no clickable links for URLs).
- Keep layout clean with zero horizontal overflow at `1020×660`.

- [ ] **Step 4: Wire `Sidebar.tsx`, `App.tsx`, `Sidebar.test.tsx`, and `bilingualViews.test.tsx`**

1. In `Sidebar.tsx`: add `nav-inventory` tile before `nav-plugins` with `Blocks` icon from `lucide-react`, `--tile-tint: var(--chart-4)`, and issue count badge (`dupGroups + dangling`).
2. In `App.tsx`: manage `inventoryData` / `loadingInventory` state, trigger `core.listInventory()` on first visit or manual refresh, pass `activeAccent = 'var(--chart-4)'`, mount `<InventoryView visible={sidebarSelection.kind === 'inventory'} ... />`.
3. Update `Sidebar.test.tsx` nav button order assertions and add `InventoryView` to `bilingualViews.test.tsx` to assert zero CJK characters in English mode.

- [ ] **Step 5: Run frontend test suite and commit**

Run: `cd apps/desktop && npm run typecheck && npm test && npm run build`
Expected: All PASS (including `no-raw-colors.test.ts`, `layout.test.ts`, `bilingualViews.test.tsx`, `Sidebar.test.tsx`, `InventoryView.test.tsx`).

```bash
git add apps/desktop/src/
git commit -m "feat(ui): add read-only InventoryView and sidebar navigation"
```

---

### Task 10: E2E Test & Full CI Verification

**Files:**
- Modify: `apps/desktop/e2e/sidecar-bridge.mjs` (seed sample skills roots + duplicate copy + dangling symlink in `seedSandbox`)
- Modify: `apps/desktop/e2e/desktop.e2e.spec.ts` (add E2E test for navigating to `nav-inventory`, inspecting duplicate & dangling entries, revealing an entry, and asserting zero horizontal overflow at `1020×660`)

- [ ] **Step 1: Seed sandbox fixtures and add Playwright E2E test**

In `apps/desktop/e2e/sidecar-bridge.mjs`, seed inside `sandboxHome`:
- `.agents/skills/demo-skill/SKILL.md`
- `.claude/skills/demo-skill` (duplicate copy)
- `.cursor/skills/broken-link` (dangling symlink to `../../.agents/skills/missing`)

In `apps/desktop/e2e/desktop.e2e.spec.ts`, add an E2E test that opens `nav-inventory`, verifies `demo-skill` and `broken-link` render, switches to English and checks zero CJK, clicks Reveal and verifies `revealedPaths`, and checks `document.documentElement.scrollWidth <= 1020` at `1020×660`.

- [ ] **Step 2: Run full CI verification suite**

```bash
python3 scripts/generate-built-in-rules.py --check
python3 scripts/test_validate_client_pack.py
swift test
swift build --product aicleaner-core
cd apps/desktop && npm run typecheck && npm test && npm run build
cd src-tauri && cargo test
cd .. && npm run test:e2e
```
Expected: All PASS with zero errors.

- [ ] **Step 3: Commit**

```bash
git add apps/desktop/e2e/
git commit -m "test(e2e): add skills inventory E2E and 1020x660 layout coverage"
```
