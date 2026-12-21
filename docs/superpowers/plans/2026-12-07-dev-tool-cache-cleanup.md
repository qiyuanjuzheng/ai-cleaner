# Dev Tool Cache Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a dedicated cross-platform **Dev Caches** subsystem to AI Cleaner that scans and safely cleans 8 global developer tool caches (`uv`, `pnpm`, `Homebrew`, `pip`, `npm`, `yarn`, `bun`, `Cargo`) plus project-level Cargo `target/` build directories discovered under configured `repoRoots`.

**Architecture:** Mirror the existing `Inventory` subsystem with a self-contained `Sources/AICleanerCore/DevCache/` module (`DevCacheModels`, `DevCacheCatalog`, `DevCacheScanner`, `DevCacheCleaner`), expose 4 snapshot-bound JSON-RPC 2.0 methods (`devCache.scan`, `devCache.preview`, `devCache.execute`, `devCache.resolvePath`) across all 4 protocol layers, and render a dedicated `DevCacheView` sidebar section in React with strict dual-metric display (exact Trash bytes vs. CLI prune total cache bytes).

**Tech Stack:** Swift 6 (`AICleanerCore`, `AICleanerSidecar`, Swift Testing / XCTest), Rust Tauri 2 (`src-tauri/src/sidecar.rs`), JSON Schema (`protocol/rpc-v1.schema.json`), React 19 + TypeScript + Vite + Vitest (`apps/desktop/`).

**Spec:** [2026-12-07-dev-tool-cache-cleanup-design.md](file:///Users/zprial/workspace/github/ai-cleaner/docs/superpowers/specs/2026-12-07-dev-tool-cache-cleanup-design.md)

## Global Constraints

- **Trash-only for file targets:** All `trashDirectory` targets MUST move to the OS Trash / Recycle Bin via `TrashPerforming` / `TrashCleaner`; never permanently delete (`removeItem`/`unlink`).
- **Fixed-argv CLI execution:** `cliPrune` commands (`uv cache prune`, `pnpm store prune`, `brew cleanup --prune=7`) MUST execute via `ProcessLaunching` with fixed `argv` templates, null `stdin`, whitelisted environment variables, 120s timeout, 64KB output cap, owner-verified executables in trusted search directories, zero shell interpolation, and no `sudo`.
- **Snapshot-bound RPCs:** `devCache.preview`, `devCache.execute`, and `devCache.resolvePath` MUST accept only `snapshotID` + `itemID(s)` — never arbitrary paths or command strings from the frontend.
- **Safety re-verification:** Every `preview` and `execute` MUST re-check `RunningProcessListing`, `SafetyGuard`, `ProjectProtectionStore` (for `projectBuild`), and `FileCleanupSnapshot` TOCTOU identity (for `trashDirectory`).
- **Protocol 4-layer sync:** Keep `protocolVersion: "1.0"` backward-compatible and update `protocol/rpc-v1.schema.json` (`additionalProperties: false`), `SidecarServer.swift`, `apps/desktop/src-tauri/src/sidecar.rs` (`ALLOWED_METHODS`), and `apps/desktop/src/rpc/{types.ts,client.ts}` in sync.
- **No raw colors & responsive minimum window:** CSS MUST use semantic tokens from `apps/desktop/src/styles/tokens.css` only (passes `no-raw-colors.test.ts`) and fit `1020×660` without clipping or horizontal overflow (passes `layout.test.ts`).
- **Bilingual i18n:** Zero hardcoded UI strings in React components; all copy and `statusReason` keys MUST exist in both `zh-CN.ts` and `en.ts` (passes `bilingualViews.test.tsx`).

---

## File Map

| File | Responsibility |
| --- | --- |
| `Sources/AICleanerCore/Models/CleanupHistoryRecord.swift` | Add `case devCache` to `CleanupOperationKind` |
| `Sources/AICleanerCore/DevCache/DevCacheModels.swift` | Core DTOs, enums (`DevCacheToolID`, `DevCacheEcosystem`, `DevCacheScope`, `DevCacheActionKind`, `DevCacheItemStatus`), snapshot, preview, and execute results |
| `Sources/AICleanerCore/DevCache/DevCacheCatalog.swift` | 8 global tool specs (env override + platform defaults + fixed `argv` + process names) and bounded Cargo `target/` discovery rules |
| `Sources/AICleanerCore/DevCache/DevCacheScanner.swift` | Global + `RepoRootStore` Cargo `target/` scanning, `SafetyGuard` path gate, `DirectorySizer`, `ProjectProtectionStore`, CLI executable probe, process check |
| `Sources/AICleanerCore/DevCache/DevCacheCleaner.swift` | Snapshot-bound `preview` & `execute`, live process/TOCTOU/protection re-checks, `cliPrune` runner + `before - after` delta, `trashDirectory` via `TrashPerforming`, `CleanupHistoryStore` recording |
| `Sources/AICleanerSidecar/SidecarServer.swift` | Wire `devCache.scan`, `devCache.preview`, `devCache.execute`, `devCache.resolvePath` + in-memory snapshot state |
| `protocol/rpc-v1.schema.json` | Add request/param schemas for the 4 `devCache.*` methods |
| `apps/desktop/src-tauri/src/sidecar.rs` | Add 4 `devCache.*` methods to `ALLOWED_METHODS` + Rust unit test assertions |
| `apps/desktop/src/rpc/types.ts` & `client.ts` | TypeScript DTOs and typed client methods for `devCache.*` |
| `apps/desktop/src/i18n/messages/{zh-CN,en}.ts` & `dtoLocalizers.ts` | Bilingual UI copy, `devCache.reason.*` status reasons, sub-labels, and `devCache` history badge |
| `apps/desktop/src/views/CleanupHistoryView.tsx` | Render `.devCache` operation badge in history list |
| `apps/desktop/src/views/DevCacheView.tsx` & `DevCacheView.css` | Dedicated Dev Caches view, dual-metric summary, ecosystem filter, global & project sections, preview modal, result banner |
| `apps/desktop/src/components/Sidebar.tsx` & `apps/desktop/src/App.tsx` | Sidebar entry, lazy scan state, reveal integration, `repoRoots.add` CTA, history refresh |

---

### Task 1: Core Models & DevCacheCatalog (8 Global Tools + Cargo `target/` Rules)

**Files:**
- Modify: `Sources/AICleanerCore/Models/CleanupHistoryRecord.swift:46-51`
- Create: `Sources/AICleanerCore/DevCache/DevCacheModels.swift`
- Create: `Sources/AICleanerCore/DevCache/DevCacheCatalog.swift`
- Test: `Tests/AICleanerCoreTests/DevCacheCatalogTests.swift`

**Interfaces:**
- Consumes: `PlatformAdapter`, `PlatformKind`, `PlatformPath`, `LocalizedMessage`, `FileCleanupSnapshot`, `ProcessLaunching`, `CoreSHA256`
- Produces:
  - `CleanupOperationKind.devCache`
  - `DevCacheToolID`, `DevCacheEcosystem`, `DevCacheScope`, `DevCacheActionKind`, `DevCacheItemStatus`
  - `DevCacheScanItem`, `DevCacheSnapshot`, `DevCachePreviewItem`, `DevCachePreviewResult`, `DevCacheExecuteStatus`, `DevCacheExecuteItemResult`, `DevCacheExecuteResult`
  - `DevCacheCatalog.resolveGlobalCandidates(platform:launcher:) -> [DevCacheCandidateSpec]`
  - `DevCacheCatalog.discoverCargoTargets(in repoRoots: [URL], platform:) -> [DevCacheCandidateSpec]`

- [ ] **Step 1: Write failing catalog & model tests**

Create `Tests/AICleanerCoreTests/DevCacheCatalogTests.swift`:
```swift
import XCTest
@testable import AICleanerCore

final class DevCacheCatalogTests: XCTestCase {
    func testMacOSDefaultGlobalPathsAndActions() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        let platform = StubPlatformAdapter(platform: .macos, homeDirectory: home, environment: [:])
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())

        let byID = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0) })
        XCTAssertEqual(byID["devcache:uv:cache"]?.cacheURL.path, "/Users/tester/Library/Caches/uv")
        XCTAssertEqual(byID["devcache:uv:cache"]?.actionKind, .cliPrune)
        XCTAssertEqual(byID["devcache:uv:cache"]?.pruneArguments, ["cache", "prune"])

        XCTAssertEqual(byID["devcache:pnpm:store"]?.cacheURL.path, "/Users/tester/Library/pnpm/store")
        XCTAssertEqual(byID["devcache:pnpm:store"]?.pruneArguments, ["store", "prune"])

        XCTAssertEqual(byID["devcache:homebrew:cache"]?.cacheURL.path, "/Users/tester/Library/Caches/Homebrew")
        XCTAssertEqual(byID["devcache:homebrew:cache"]?.pruneArguments, ["cleanup", "--prune=7"])

        XCTAssertEqual(byID["devcache:npm:_cacache"]?.cacheURL.path, "/Users/tester/.npm/_cacache")
        XCTAssertEqual(byID["devcache:npm:_cacache"]?.actionKind, .trashDirectory)
        XCTAssertEqual(byID["devcache:bun:cache"]?.cacheURL.path, "/Users/tester/.bun/install/cache")
        XCTAssertEqual(byID["devcache:cargo:registry-cache"]?.cacheURL.path, "/Users/tester/.cargo/registry/cache")
        XCTAssertEqual(byID["devcache:cargo:git-checkouts"]?.cacheURL.path, "/Users/tester/.cargo/git/checkouts")
    }

    func testWindowsSkipsHomebrewAndUsesLocalAppData() {
        let home = URL(fileURLWithPath: "/tmp/win-home", isDirectory: true)
        let local = home.appendingPathComponent("AppData/Local", isDirectory: true)
        let platform = StubPlatformAdapter(
            platform: .windows,
            homeDirectory: home,
            environment: ["LOCALAPPDATA": local.path]
        )
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())
        XCTAssertFalse(candidates.contains(where: { $0.toolID == .homebrew }))
        XCTAssertTrue(candidates.contains(where: { $0.id == "devcache:uv:cache" && $0.cacheURL.path.hasSuffix("uv/cache") }))
    }

    func testEnvironmentOverridesTakePrecedence() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        let platform = StubPlatformAdapter(
            platform: .macos,
            homeDirectory: home,
            environment: [
                "UV_CACHE_DIR": "/custom/uv-cache",
                "CARGO_HOME": "/custom/cargo",
            ]
        )
        let candidates = DevCacheCatalog.resolveGlobalCandidates(platform: platform, launcher: StubLauncher())
        let byID = Dictionary(uniqueKeysWithValues: candidates.map { ($0.id, $0) })
        XCTAssertEqual(byID["devcache:uv:cache"]?.cacheURL.path, "/custom/uv-cache")
        XCTAssertEqual(byID["devcache:cargo:registry-cache"]?.cacheURL.path, "/custom/cargo/registry/cache")
    }

    func testDiscoverCargoTargetsRequiresCargoTomlAndMarkerAndRespectsDepth() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("devcache-cargo-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }

        // Valid Rust project at depth 2
        let validProj = root.appendingPathComponent("apps/rust-app", isDirectory: true)
        let validTarget = validProj.appendingPathComponent("target", isDirectory: true)
        try FileManager.default.createDirectory(at: validTarget.appendingPathComponent("debug"), withIntermediateDirectories: true)
        try "[package]\nname = \"demo\"\n".write(to: validProj.appendingPathComponent("Cargo.toml"), atomically: true, encoding: .utf8)

        // Non-Rust target/ directory (no Cargo.toml) -> must be ignored
        let nonRustTarget = root.appendingPathComponent("java-app/target", isDirectory: true)
        try FileManager.default.createDirectory(at: nonRustTarget, withIntermediateDirectories: true)

        // Cargo.toml with unmarked empty/non-cargo target/ -> must be ignored
        let unmarkedProj = root.appendingPathComponent("unmarked-rust", isDirectory: true)
        try FileManager.default.createDirectory(at: unmarkedProj.appendingPathComponent("target/custom"), withIntermediateDirectories: true)
        try "[package]\nname = \"u\"\n".write(to: unmarkedProj.appendingPathComponent("Cargo.toml"), atomically: true, encoding: .utf8)

        let discovered = DevCacheCatalog.discoverCargoTargets(in: [root], platform: HostPlatformAdapter.shared)
        XCTAssertEqual(discovered.count, 1)
        XCTAssertEqual(discovered.first?.toolID, .cargoTarget)
        XCTAssertEqual(discovered.first?.scope, .projectBuild)
        XCTAssertEqual(discovered.first?.projectName, "rust-app")
        XCTAssertEqual(discovered.first?.cacheURL.standardizedFileURL.path, validTarget.standardizedFileURL.path)
    }

    func testCleanupOperationKindEncodesDevCache() throws {
        let data = try JSONEncoder().encode(CleanupOperationKind.devCache)
        let decoded = try JSONDecoder().decode(CleanupOperationKind.self, from: data)
        XCTAssertEqual(decoded, .devCache)
    }
}
```
*(Include minimal `StubPlatformAdapter` and `StubLauncher` test helpers in the test file or a shared helper file under `Tests/AICleanerCoreTests/`.)*

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter DevCacheCatalogTests`
Expected: FAIL with missing `DevCacheCatalog`, `DevCacheToolID`, and `CleanupOperationKind.devCache`.

- [ ] **Step 3: Add `CleanupOperationKind.devCache`, `DevCacheModels.swift`, and `DevCacheCatalog.swift`**

1. In `Sources/AICleanerCore/Models/CleanupHistoryRecord.swift`, add `case devCache` to `CleanupOperationKind`:
```swift
public enum CleanupOperationKind: String, Codable, Hashable, Sendable {
    case cleanup
    case uninstall
    case devCache
}
```
2. Create `Sources/AICleanerCore/DevCache/DevCacheModels.swift` defining all DTOs from Spec §3.1 (`DevCacheToolID`, `DevCacheEcosystem`, `DevCacheScope`, `DevCacheActionKind`, `DevCacheItemStatus`, `DevCacheScanItem`, `DevCacheSnapshot`, `DevCachePreviewItem`, `DevCachePreviewResult`, `DevCacheExecuteStatus`, `DevCacheExecuteItemResult`, `DevCacheExecuteResult`). Note: `fileSnapshot: FileCleanupSnapshot?` is held in an internal `DevCacheSnapshotStore` / internal field (excluded from `CodingKeys` so it is never serialized over JSON-RPC or trusted from client input).
3. Create `Sources/AICleanerCore/DevCache/DevCacheCatalog.swift`:
   - `DevCacheCandidateSpec` struct carrying `id`, `toolID`, `toolName`, `subLabelKey`, `projectName`, `projectRootURL`, `ecosystem`, `scope`, `cacheURL`, `actionKind`, `executableName`, `pruneArguments`, `processNames`, `preservedEnvKeys`.
   - `resolveGlobalCandidates(platform:launcher:)`: resolves all 8 tools (`uv`, `pnpm`, `homebrew` [POSIX only], `pip`, `npm` [`_cacache`, `_npx`, `_logs`], `yarn`, `bun`, `cargo` [`registry/cache`, `registry/src`, `git/db`, `git/checkouts`]) honoring environment overrides (`UV_CACHE_DIR`, `PNPM_STORE_DIR` + read-only `pnpm store path` fallback, `HOMEBREW_CACHE`, `PIP_CACHE_DIR`, `npm_config_cache`/`NPM_CONFIG_CACHE`, `YARN_CACHE_FOLDER`, `BUN_INSTALL_CACHE_DIR`, `CARGO_HOME`).
   - `discoverCargoTargets(in repoRoots: [URL], platform:)`: bounded BFS/DFS up to max depth 4, skipping hidden directories (`.git`, etc.), `node_modules`, `.venv`, `target` internals, and symlinks/reparse points; accepts `dir/target` only when `dir/Cargo.toml` is a regular file, `dir/target` is a real directory (not symlink), and `dir/target` contains at least one Cargo marker (`CACHEDIR.TAG`, `.rustc_info.json`, `debug`, or `release`). Generates deterministic `id = "devcache:cargo-target:\(CoreSHA256.hex(of: normalizedPath).prefix(16))"`.

- [ ] **Step 4: Run test to verify it passes**

Run: `swift test --filter DevCacheCatalogTests`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Models/CleanupHistoryRecord.swift Sources/AICleanerCore/DevCache/DevCacheModels.swift Sources/AICleanerCore/DevCache/DevCacheCatalog.swift Tests/AICleanerCoreTests/DevCacheCatalogTests.swift
git commit -m "feat(core): add DevCache models and catalog for 8 tools and Cargo targets"
```

---

### Task 2: DevCacheScanner (Global + Cargo `target/`, `SafetyGuard`, CLI & Process Probes)

**Files:**
- Create: `Sources/AICleanerCore/DevCache/DevCacheScanner.swift`
- Test: `Tests/AICleanerCoreTests/DevCacheScannerTests.swift`

**Interfaces:**
- Consumes: `DevCacheCatalog`, `DevCacheModels`, `SafetyGuard`, `DirectorySizer`, `RepoRootStore`, `ProjectProtectionStore`, `RunningProcessListing`, `PackageManagerRunner` (executable resolution / ownership verification)
- Produces:
  - `DevCacheScannedSnapshot` (bundles public `snapshot: DevCacheSnapshot` plus internal `entriesByID: [String: DevCacheResolvedEntry]` holding `candidate`, `resolvedExecutable: URL?`, `fileSnapshot: FileCleanupSnapshot?`)
  - `DevCacheScanner.scan() -> DevCacheScannedSnapshot`

- [ ] **Step 1: Write failing scanner tests**

Create `Tests/AICleanerCoreTests/DevCacheScannerTests.swift` covering:
1. `testEnvPathPointingToHomeOrEtcIsMarkedProtected`: setting `UV_CACHE_DIR` or `PIP_CACHE_DIR` to `$HOME` or `/etc` marks the item `status == .protected` and `statusReason == "envPathProtected"`.
2. `testCliPruneToolWithoutExecutableIsMarkedCliUnavailable`: existing `uv` cache dir with no `uv` binary in trusted directories returns `status == .cliUnavailable`, `statusReason == "cliNotFound"`, `sizeBytes > 0`, `sizeIsEstimate == true`.
3. `testRunningProcessMarksItemRunningBlocked`: stub `RunningProcessListing` returning `["uv", "cargo"]` marks `uv` and `cargo` items `status == .runningBlocked`, `statusReason == "processRunning"`.
4. `testProtectedCargoProjectMarksTargetProtected`: `ProjectProtectionStore` containing the Rust project path marks its `cargoTarget` item `status == .protected`, `statusReason == "projectProtected"`.
5. `testMissingNonInstalledToolIsOmittedAndEmptyInstalledToolIsMarkedEmpty`: verifies inclusion rule from Spec §3.1 and accurate `readyTrashBytes` vs `readyPruneTotalBytes` totals.

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter DevCacheScannerTests`
Expected: FAIL with `DevCacheScanner` not defined.

- [ ] **Step 3: Implement `DevCacheScanner.swift`**

Implement `DevCacheScanner` with injectable dependencies (`platform`, `safetyGuard`, `sizer`, `repoRootStore`, `projectProtectionStore`, `processLister`, `launcher`, `executableSearchDirectories`):
- Resolve trusted CLI executable path for `cliPrune` tools using the same owner-verified (current UID or root) fixed search directories pattern as `PackageManagerRunner` (including `~/.local/bin`, `~/.cargo/bin`, `PNPM_HOME`, `/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin`).
- Validate every candidate `cacheURL` against `SafetyGuard` (reject empty/relative/`..`, home root, system/privacy roots, symlink escapes).
- For `projectBuild` (`cargoTarget`), load `ProjectProtectionStore.loadUninstallProtectedPaths()` (fail-closed: if store cannot be read, treat project build targets as `protected`).
- Run `DirectorySizer.inspect(url:safetyGuard:captureSnapshot:)` concurrently; capture `FileCleanupSnapshot` for `trashDirectory` targets.
- Aggregate `totalBytes`, `readyTrashBytes` (only `status == .ready && actionKind == .trashDirectory`), `readyPruneTotalBytes` (only `status == .ready && actionKind == .cliPrune`), and `configuredRepoRootCount`.

- [ ] **Step 4: Run test to verify it passes**

Run: `swift test --filter DevCacheScannerTests`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/DevCache/DevCacheScanner.swift Tests/AICleanerCoreTests/DevCacheScannerTests.swift
git commit -m "feat(core): add DevCacheScanner with SafetyGuard, CLI probe, and Cargo target discovery"
```

---

### Task 3: DevCacheCleaner (Snapshot-bound Preview & Execute, `cliPrune` + `trashDirectory`, History)

**Files:**
- Create: `Sources/AICleanerCore/DevCache/DevCacheCleaner.swift`
- Test: `Tests/AICleanerCoreTests/DevCacheCleanerTests.swift`

**Interfaces:**
- Consumes: `DevCacheScannedSnapshot`, `DevCacheScanner`, `SafetyGuard`, `TrashPerforming`, `DirectorySizer`, `ProcessLaunching`, `RunningProcessListing`, `ProjectProtectionStore`, `CleanupHistoryStore`
- Produces:
  - `DevCacheCleanerError` (`unknownSnapshot`, `invalidItemIDs([String])`)
  - `DevCacheCleaner.preview(snapshot: DevCacheScannedSnapshot, itemIDs: [String]) throws -> DevCachePreviewResult`
  - `DevCacheCleaner.execute(snapshot: DevCacheScannedSnapshot, itemIDs: [String]) throws -> (result: DevCacheExecuteResult, refreshed: DevCacheScannedSnapshot)`

- [ ] **Step 1: Write failing cleaner tests**

Create `Tests/AICleanerCoreTests/DevCacheCleanerTests.swift` covering:
1. `testPreviewRejectsEmptyOrUnknownItemIDs`: throws `DevCacheCleanerError.invalidItemIDs`.
2. `testPreviewReverifiesRunningProcessLive`: item was `.ready` at scan time, but `RunningProcessListing` now reports `"pnpm"` → preview places it in `blockedItems` with `statusReason == "processRunning"`.
3. `testExecuteCliPruneInvokesFixedArgvComputesBeforeAfterDeltaAndRecordsHistory`: stub `ProcessLaunching` verifies exact `["cache", "prune"]` argv and whitelisted env, deletes half the files in the temp cache dir to simulate prune, asserts `freedBytes == beforeBytes - afterBytes`, and asserts `CleanupHistoryStore` contains a `.devCache` record with matching `freedBytes`.
4. `testExecuteCliPruneClampsNegativeDeltaAndHandlesTimeout`: stub returns `timedOut: true` → item result is `.failed`, `statusReason == "commandTimedOut"`, `freedBytes == 0`.
5. `testExecuteTrashDirectoryMovesToTrashAndBlocksOnTOCTOUMismatch`:
   - Normal case: `TrashPerforming` spy receives the cache dir URL (not permanent delete), `freedBytes == beforeBytes`, history recorded.
   - TOCTOU case: modify a file inside cache dir after scan → blocked with `statusReason == "snapshotStale"`, `TrashPerforming` is NOT called.
6. `testExecuteProjectBuildReverifiesProjectProtection`: project becomes protected after scan → blocked with `statusReason == "projectProtected"`, `TrashPerforming` is NOT called.

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter DevCacheCleanerTests`
Expected: FAIL with `DevCacheCleaner` not defined.

- [ ] **Step 3: Implement `DevCacheCleaner.swift`**

Implement `DevCacheCleaner`:
- Validate `itemIDs` (non-empty, deduplicated, all present in `snapshot.entriesByID`).
- `preview`: re-check `RunningProcessListing`, `ProjectProtectionStore` (for `projectBuild`), and `SafetyGuard`; partition into executable `items` and `blockedItems` with exact `trashBytes`, `pruneTotalBytes`, and `commandPreview`.
- `execute`:
  - Re-check live running processes, `ProjectProtectionStore`, and `SafetyGuard`.
  - For `trashDirectory`: verify `FileCleanupSnapshot` matches current filesystem state (`snapshotStale` if changed), call `trashPerformer.trashItem(at:)` (never `removeItem`).
  - For `cliPrune`: re-verify executable ownership, measure `beforeBytes` via `DirectorySizer`, run `launcher.run(executable:arguments:environment:timeout:120,outputLimit:64*1024)` with whitelisted env (`HOME`, `PATH`, `LANG`, plus `candidate.preservedEnvKeys`), re-measure `afterBytes`, compute `freedBytes = max(0, beforeBytes - afterBytes)`.
  - If any item succeeded, append a `CleanupHistoryRecord(freedBytes: totalFreedBytes, trashedCount: succeededCount, clientBreakdown: ..., sampleItemNames: ..., kind: .devCache)` to `CleanupHistoryStore`.
  - Re-run `scanner.scan()` to return a fresh `DevCacheScannedSnapshot` alongside `DevCacheExecuteResult`.

- [ ] **Step 4: Run test to verify it passes**

Run: `swift test --filter DevCacheCleanerTests`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/DevCache/DevCacheCleaner.swift Tests/AICleanerCoreTests/DevCacheCleanerTests.swift
git commit -m "feat(core): add DevCacheCleaner with cliPrune, Trash-only, TOCTOU, and history recording"
```

---

### Task 4: 4-Layer JSON-RPC 2.0 Wiring (Schema, Sidecar, Rust Whitelist, TS Client)

**Files:**
- Modify: `protocol/rpc-v1.schema.json`
- Modify: `Sources/AICleanerSidecar/SidecarServer.swift`
- Modify: `apps/desktop/src-tauri/src/sidecar.rs`
- Modify: `apps/desktop/src/rpc/types.ts`
- Modify: `apps/desktop/src/rpc/client.ts`
- Modify: `apps/desktop/src/rpc/protocol.test.ts`
- Modify: `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`

**Interfaces:**
- Consumes: `DevCacheScanner`, `DevCacheCleaner`, `DevCacheModels`
- Produces:
  - JSON-RPC methods: `devCache.scan`, `devCache.preview`, `devCache.execute`, `devCache.resolvePath`
  - TS client methods: `scanDevCaches(forceRefresh?)`, `previewDevCacheCleanup(snapshotID, itemIDs)`, `executeDevCacheCleanup(snapshotID, itemIDs)`, `resolveDevCachePath(snapshotID, itemID)`

- [ ] **Step 1: Add failing protocol, Rust, and Sidecar tests**

1. In `apps/desktop/src/rpc/protocol.test.ts`, assert `devCache.scan`, `devCache.preview`, `devCache.execute`, `devCache.resolvePath` are present in `ALLOWED_METHODS` and validated by `rpc-v1.schema.json` (including rejecting unknown params).
2. In `apps/desktop/src-tauri/src/sidecar.rs` tests, assert `is_allowed_method` returns `true` for all 4 `devCache.*` methods.
3. In `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`, add `testDevCacheScanPreviewExecuteAndResolvePathFlow` verifying scan → resolvePath → preview → execute → invalid snapshotID rejection.

- [ ] **Step 2: Run tests to verify they fail**

Run:
```bash
cd apps/desktop && npm test -- src/rpc/protocol.test.ts
cd src-tauri && cargo test
swift test --filter SidecarFlowTests
```
Expected: FAIL on missing `devCache.*` methods.

- [ ] **Step 3: Implement all 4 protocol layers in sync**

1. `protocol/rpc-v1.schema.json`: add the 4 method names to the method enum and add `if/then` param schemas with `"additionalProperties": false`:
   - `devCache.scan`: optional `{ forceRefresh?: boolean }`
   - `devCache.preview`: required `{ snapshotID: string, itemIDs: string[] (minItems: 1) }`
   - `devCache.execute`: required `{ snapshotID: string, itemIDs: string[] (minItems: 1) }`
   - `devCache.resolvePath`: required `{ snapshotID: string, itemID: string }`
2. `Sources/AICleanerSidecar/SidecarServer.swift`: store `latestDevCacheSnapshot: DevCacheScannedSnapshot?` on server state, wire the 4 switch cases, validate `snapshotID` strictly against cached snapshot, and update `latestDevCacheSnapshot` on `scan` and `execute`.
3. `apps/desktop/src-tauri/src/sidecar.rs`: append `"devCache.scan"`, `"devCache.preview"`, `"devCache.execute"`, `"devCache.resolvePath"` to `ALLOWED_METHODS`.
4. `apps/desktop/src/rpc/types.ts` & `apps/desktop/src/rpc/client.ts`: add TypeScript interfaces matching `DevCacheModels.swift` (plus `CleanupOperationKind` union including `'devCache'`) and add the 4 typed client methods.

- [ ] **Step 4: Run all 4-layer verification tests**

Run:
```bash
swift test --filter SidecarFlowTests
swift build --product aicleaner-core
cd apps/desktop && npm run typecheck && npm test -- src/rpc/protocol.test.ts
cd src-tauri && cargo test
```
Expected: All PASS.

- [ ] **Step 5: Commit**

```bash
git add protocol/rpc-v1.schema.json Sources/AICleanerSidecar/SidecarServer.swift apps/desktop/src-tauri/src/sidecar.rs apps/desktop/src/rpc/types.ts apps/desktop/src/rpc/client.ts apps/desktop/src/rpc/protocol.test.ts Tests/AICleanerSidecarTests/SidecarFlowTests.swift
git commit -m "feat(rpc): wire devCache.scan/preview/execute/resolvePath across all 4 layers"
```

---

### Task 5: Bilingual i18n Messages, DTO Localizers & History Badge

**Files:**
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`
- Modify: `apps/desktop/src/i18n/messages/en.ts`
- Modify: `apps/desktop/src/i18n/dtoLocalizers.ts`
- Modify: `apps/desktop/src/views/CleanupHistoryView.tsx`
- Test: `apps/desktop/src/views/CleanupHistoryView.test.tsx`

**Interfaces:**
- Consumes: `DevCacheScanItem`, `DevCacheStatusReason` keys (`cliNotFound`, `processRunning`, `envPathProtected`, `projectProtected`, `snapshotStale`, `commandTimedOut`, `commandFailed`, `trashFailed`)
- Produces:
  - `localizeDevCacheStatusReason(reason, fallbackMessage, t)`
  - `localizeDevCacheSubLabel(subLabelKey, t)`
  - `sidebar.nav.devCache`, `sidebar.nav.devCacheTitle`, `devCache.*` message keys in `zh-CN.ts` and `en.ts`
  - `history.kind.devCache` badge in `CleanupHistoryView.tsx`

- [ ] **Step 1: Add failing test for `devCache` history record badge**

In `apps/desktop/src/views/CleanupHistoryView.test.tsx`, add a test rendering a `CleanupHistoryRecord` with `kind: 'devCache'` and asserting the localized Dev Caches badge is shown in both `zh-CN` and `en`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/desktop && npm test -- src/views/CleanupHistoryView.test.tsx`
Expected: FAIL on missing `devCache` history label.

- [ ] **Step 3: Add bilingual keys, localizers, and history badge**

1. Add all `sidebar.nav.devCache*`, `devCache.*`, `devCache.reason.*`, `devCache.subLabel.*`, and `history.kind.devCache` keys to both `apps/desktop/src/i18n/messages/zh-CN.ts` and `apps/desktop/src/i18n/messages/en.ts`.
2. Add `localizeDevCacheStatusReason` and `localizeDevCacheSubLabel` to `apps/desktop/src/i18n/dtoLocalizers.ts`.
3. Update `apps/desktop/src/views/CleanupHistoryView.tsx` to render `t('history.kind.devCache')` when `record.kind === 'devCache'`.

- [ ] **Step 4: Run typecheck and i18n/history tests**

Run: `cd apps/desktop && npm run typecheck && npm test -- src/views/CleanupHistoryView.test.tsx src/i18n/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/i18n/messages/zh-CN.ts apps/desktop/src/i18n/messages/en.ts apps/desktop/src/i18n/dtoLocalizers.ts apps/desktop/src/views/CleanupHistoryView.tsx apps/desktop/src/views/CleanupHistoryView.test.tsx
git commit -m "feat(i18n): add bilingual Dev Caches messages, localizers, and history badge"
```

---

### Task 6: Frontend `DevCacheView` & Confirmation Modal

**Files:**
- Create: `apps/desktop/src/views/DevCacheView.tsx`
- Create: `apps/desktop/src/views/DevCacheView.css`
- Test: `apps/desktop/src/views/DevCacheView.test.tsx`

**Interfaces:**
- Consumes: `DevCacheSnapshot`, `DevCachePreviewResult`, `DevCacheExecuteResult`, `useI18n()`, `formatBytes`, `trashName`, `revealActionTitle`, `localizeDevCacheStatusReason`, `localizeDevCacheSubLabel`
- Produces: `DevCacheView` component accepting props `{ snapshot, loading, error, platform, onRescan, onPreview, onExecute, onRevealPath, onAddRepoRoot }`

- [ ] **Step 1: Write failing `DevCacheView` component tests**

Create `apps/desktop/src/views/DevCacheView.test.tsx` covering:
1. Dual-metric summary card renders `readyTrashBytes` and `readyPruneTotalBytes` separately (never summing estimated prune bytes into exact trash bytes).
2. Ecosystem filter tabs (`all`, `python`, `javascript`, `rust`, `system`) filter both global and project sections accurately.
3. Global section renders `cliPrune` badge + command preview (`uv cache prune`) vs `trashDirectory` badge; disabled states (`cliUnavailable`, `runningBlocked`, `protected`, `empty`) disable checkboxes and show localized reason text.
4. Project Build section (`Cargo target/`) displays project name + exact bytes; when `configuredRepoRootCount === 0`, renders empty-state CTA button calling `onAddRepoRoot`.
5. Clicking clean opens preview modal separated into "Official Prune Commands (not moved to Trash)" and "Move to Trash (recoverable)" plus blocked warnings; confirming calls `onExecute` and renders result summary banner with `totalFreedBytes`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/desktop && npm test -- src/views/DevCacheView.test.tsx`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `DevCacheView.tsx` and `DevCacheView.css`**

- Follow `InventoryView.tsx` / `InventoryView.css` layout conventions and use **only** semantic tokens from `apps/desktop/src/styles/tokens.css` (zero hex/rgb/rgba/hsl literals).
- Ensure responsive layout at `1020×660` with `min-width: 0`, ellipsis truncation on long paths, and no horizontal overflow.
- Keep `empty` items collapsed or visually muted at the bottom of the global section so actionable caches stay prominent.
- Include accessible confirmation modal (`role="dialog"`, `aria-modal="true"`, Escape to close when not executing).

- [ ] **Step 4: Run component, color-token, and layout tests**

Run: `cd apps/desktop && npm run typecheck && npm test -- src/views/DevCacheView.test.tsx src/styles/no-raw-colors.test.ts src/styles/layout.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/views/DevCacheView.tsx apps/desktop/src/views/DevCacheView.css apps/desktop/src/views/DevCacheView.test.tsx
git commit -m "feat(desktop): add DevCacheView with dual-metric summary, Cargo target section, and preview modal"
```

---

### Task 7: Sidebar & `App.tsx` Integration + Full-Stack Verification

**Files:**
- Modify: `apps/desktop/src/components/Sidebar.tsx`
- Modify: `apps/desktop/src/App.tsx`
- Modify: `apps/desktop/src/i18n/bilingualViews.test.tsx`

**Interfaces:**
- Consumes: `DevCacheView`, `rpcClient.scanDevCaches/previewDevCacheCleanup/executeDevCacheCleanup/resolveDevCachePath`, existing `repoRoots.add` picker & `revealInFileManager`
- Produces: End-to-end working Dev Caches sidebar view in the desktop app, verified in both `zh-CN` and `en`.

- [ ] **Step 1: Add failing bilingual view test for `DevCacheView` in English mode**

In `apps/desktop/src/i18n/bilingualViews.test.tsx`, add a test rendering `DevCacheView` (with both global cache items, a Cargo `target/` item, a `runningBlocked` item, and open preview modal) under `locale = 'en'` and asserting zero CJK characters (`/[\u4e00-\u9fff]/`).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd apps/desktop && npm test -- src/i18n/bilingualViews.test.tsx`
Expected: FAIL (until wired or if any CJK leaks).

- [ ] **Step 3: Wire `Sidebar.tsx` and `App.tsx`**

1. In `apps/desktop/src/components/Sidebar.tsx`, add `'devCache'` to the sidebar selection union and render the `nav-dev-cache` tile next to `nav-inventory` (using `t('sidebar.nav.devCache')`).
2. In `apps/desktop/src/App.tsx`:
   - Add `devCache` state (`snapshot`, `loading`, `error`), lazy-load on first selection of `{ kind: 'devCache' }`;
   - Wire `onRescan` (`scanDevCaches(true)`), `onPreview`, `onExecute` (updates `devCache` snapshot and reloads `history.list`), `onRevealPath` (`resolveDevCachePath` → host `reveal`), and `onAddRepoRoot` (reuses existing directory picker + `repoRoots.add` → triggers `scanDevCaches(true)`).

- [ ] **Step 4: Run full-stack verification suite**

Run every required CI gate from `AGENTS.md`:
```bash
python3 scripts/generate-built-in-rules.py --check
swift test
swift build --product aicleaner-core
cd apps/desktop && npm run typecheck && npm test && npm run build
cd src-tauri && cargo test
```
Expected: Every command exits `0` with all tests passing.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/components/Sidebar.tsx apps/desktop/src/App.tsx apps/desktop/src/i18n/bilingualViews.test.tsx
git commit -m "feat(desktop): integrate Dev Caches view into sidebar and app shell"
```
