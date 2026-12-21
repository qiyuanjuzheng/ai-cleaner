# Skills & MCP Inventory (M1.5: Unified Cleanup) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build M1.5 of the Skills & MCP Inventory subsystem — a `.skillMount` `SafetyGuard` profile for dangling symlinks (macOS/Linux only, roots owned by `SafetyGuard`), an `InventoryCleaner` that derives `CleanableItem`s from the inventory snapshot by ID, re-verifies the plan before moving anything, and delegates to `TrashCleaner`; `inventory.preview` + `inventory.execute` JSON-RPC methods with token binding; and the `InventoryView` cleanup action bar + confirmation modal + history record.

**Architecture:** `SidecarServer` holds a dedicated `inventoryCleaner: InventoryCleaner?` rebuilt after every successful `inventory.list` with a `SafetyGuard` whose `skillMountRoots` is derived from the accepted `skillsRoot` sources of that same snapshot. `inventory.preview` validates `entryIds` against the current snapshot's `removable` flags, runs a top-level soft-protection pre-check, and issues a single-use token bound to `revision + sorted entryIds`. `inventory.execute` re-verifies the plan (premise failures abort the whole batch before any file moves; per-item drift skips just that item), then calls `TrashCleaner.trash()` and records to `CleanupHistoryStore`.

**Tech Stack:** Swift 6 (`AICleanerCore`, `AICleanerSidecar`), Rust / Tauri 2 (`apps/desktop/src-tauri`), React 19 + TypeScript + Vite + Vitest (`apps/desktop/src`), JSON Schema (`protocol/`), Playwright E2E.

**Spec:** [docs/superpowers/specs/2026-12-04-skills-mcp-inventory-design.md](../specs/2026-12-04-skills-mcp-inventory-design.md) — §3.4–3.6, §5, §6, §7.2–7.3, §8, §9.4, §9.6, §11, §12 items 10–13.

## Global Constraints

- **Git workflow:** Work on branch `feat/skills-mcp-inventory-m1.5` (already created from `dev`); PR base must target `dev` (never `main`).
- **M1.5 scope boundary:** Cleanup of duplicate-copy real directories and dangling symlinks only. Do NOT relax Windows reparse-point protection. Do NOT relax any soft-protection rule. Do NOT implement `keepRule` switching, `keepManual`, MCP health, or dependency checks (deferred).
- **Trash-only, never permanent delete:** All removals go through `TrashCleaner` → OS Trash. Never `removeItem`/`unlink` a user target.
- **ID-only execution:** `inventory.preview` accepts only `entryIds` whose `removable == true` in the current snapshot; `inventory.execute` accepts only `{ token }`. Paths are derived by core from its own snapshot. The frontend never sends paths.
- **Root set ownership:** `.skillMount` roots live in `SafetyGuard.skillMountRoots`, injected only by `SidecarServer` from `InventorySourceCatalog` output. `validateTarget` must not accept roots as a parameter. Empty set → fail-closed.
- **Zero new dependencies:** No new npm, SwiftPM, or Cargo packages.
- **No raw colors in CSS:** `apps/desktop/src/styles/no-raw-colors.test.ts` fails on hex/rgb/rgba/hsl literals; use semantic tokens.
- **Bilingual i18n:** Zero hardcoded UI strings in React; all copy in `zh-CN.ts` + `en.ts`; zero CJK characters in English mode.
- **Minimum window:** No horizontal overflow or clipping at `1020×660`.
- **Protocol v1.0 sync:** New JSON-RPC methods update all four layers (`protocol/rpc-v1.schema.json`, `SidecarServer.swift`, `sidecar.rs` `ALLOWED_METHODS`, `rpc/types.ts` + `rpc/client.ts`) plus `apps/desktop/e2e/sidecar-bridge.mjs`. `ALLOWED_METHODS` 45 → 47.
- **Windows test helper:** Hard links in tests must use `TestSandbox.createHardLink(at:to:)`, never `FileManager.linkItem` (which creates a symlink on Windows).

## Verified API Facts (checked against the codebase on 2026-12-05)

These names are what the code actually uses. Do not invent alternatives.

| What | Actual name / shape |
|---|---|
| `CleanupResult` fields | `trashedItems: [TrashedItemRecord]`, `skippedProtectedItems: [CleanupFailure]`, `failedItems: [CleanupFailure]`, `freedBytes: Int64`, `completedAt: Date`, `sessionGuard: SessionGuardSummary` |
| `CleanupResult.init` | `init(trashedItems:skippedProtectedItems:failedItems:freedBytes:completedAt: = Date(), sessionGuard: = .none)` |
| `CleanupFailure.init` | `init(item: CleanableItem, reason: String, reasonMessage: LocalizedMessage? = nil)` |
| `RPCWire.cleanup` wire keys | `trashedItems` (each with `item`, `resultingTrashPath`, `trashedBytes`), `skippedProtectedItems`, `failedItems`, `trashedCount`, `freedBytes`, `completedAt`, optional `sessionGuard` |
| `RPCError.invalidConfirmation` | code `-32006`, name `CONFIRMATION_TOKEN_INVALID` (defined in `Sources/AICleanerSidecar/RPCValue.swift:119`) |
| `RPCError.invalidParams` | code `-32602` |
| `SkillInventoryScanner.computeDirectoryMetrics` | `private static func computeDirectoryMetrics(rootURL: URL, platform: any PlatformAdapter, isCancelled: () -> Bool) -> DirMetrics` where `private struct DirMetrics { sizeBytes, reclaimableBytes, sharedBytes, fileCount, contentHash: String }` |
| `SkillInventoryScanner.scan` | `scan(sources:platform:isCancelled: = { false })` |
| `SkillDedupePlanner.plan` | `plan(scan:sources:platform: PlatformKind, keepRule:rejectedSources:revision:generatedAt:mcpServers:)` |
| `ResolvedInventorySource.init` | the test helper in `SkillInventoryScannerTests` passes only `sourceID, clientID, kind, url, trust, allowsCleanup` |
| `LocalizedMessage.init` | `init(key: String, params: [String: LocalizedParam]? = nil)`; `LocalizedParam.string(String)` |
| `SafetyDecision` | `case allowed`, `case blocked(reason:localized:)`; `.isAllowed`, `.blockReason`, `.localizedReason: LocalizedMessage?`; internal helper `.blocked(_, key:, params:)` |
| `SafetyGuard.validateHardProtection` | `private func validateHardProtection(path:allowContainerRoots: = false, allowUserOverride: = false, allowUninstallClientRoots: = false) -> SafetyDecision` |
| `SafetyGuard.validateEntry` | `public func validateEntry(url: URL, isDirectory: Bool) -> SafetyDecision` |
| `ScanCategory.custom`, `CleanupRecommendation.reviewSuggested` | exist |
| `CleanupHistoryStore` | `init(storageURL: URL)`; `record(result:at:kind:) throws -> CleanupHistoryRecord?` |
| `TestClient` (SidecarFlowTests) | `call(_:_:)`, `expectError(_ code: Int64, from:_, _)`; no `errorCode` helper |
| TS `CleanupResultDTO` | `trashedItems`, `skippedProtectedItems`, `failedItems`, `freedBytes`, … (in `rpc/types.ts:300`) |
| TS localized-message DTO | `LocalizedMessageDTO` (`reasonMessage?: LocalizedMessageDTO`) |
| Reason localisation | `translator.resolveLocalizedMessage(msg, fallback)`; `zh-CN` shows the raw Chinese `reason`, `en` resolves the key |
| `InventoryView.test.tsx` helpers | `makeEntity(overrides)`, `makeUnlinked(overrides)`, `makeInventoryData()`, `renderView(overrides, locale)` |
| i18n interpolation | `t('key', { param: value })` |
| `CoreClient` | single `export class CoreClient` in `client.ts:345`; transports are `TauriCoreTransport` / `HttpBridgeTransport` |

---

## File Structure

### Created Files
- `Sources/AICleanerCore/Inventory/InventoryCleaner.swift` — Plan derivation from snapshot IDs, top-level soft-protection pre-check, A/B re-verification, `CleanableItem` derivation, `TrashCleaner` delegation.
- `Tests/AICleanerCoreTests/InventoryCleanerTests.swift`
- `protocol/inventory-cleanup-v1.schema.json` — DTO shapes for `inventory.preview` / `inventory.execute`.

### Modified Files
- `Sources/AICleanerCore/Models/ScanRule.swift` — `RuleSafetyProfile.skillMount`.
- `Sources/AICleanerCore/Rules/SafetyGuard.swift` — `skillMountRoots`, `withSkillMountRoots`, `skillMountRootKeys`, `.skillMount` branch.
- `Tests/AICleanerCoreTests/SafetyGuardTests.swift`
- `Sources/AICleanerCore/Inventory/InventoryModels.swift` — plan models.
- `Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift` — `computeDirectoryMetrics` + `DirMetrics` made `internal`.
- `protocol/rpc-v1.schema.json`, `protocol/fixtures/rpc-v1-samples.json`
- `Sources/AICleanerSidecar/RPCWire.swift`, `SidecarServer.swift`
- `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`
- `apps/desktop/src-tauri/src/sidecar.rs`
- `apps/desktop/src/rpc/types.ts`, `client.ts`, `protocol.test.ts`
- `apps/desktop/src/i18n/messages/zh-CN.ts`, `en.ts`
- `apps/desktop/src/views/InventoryView.tsx`, `InventoryView.css`, `InventoryView.test.tsx`, `bilingualViews.test.tsx`
- `apps/desktop/src/App.tsx`
- `apps/desktop/e2e/sidecar-bridge.mjs`, `apps/desktop/e2e/desktop.e2e.spec.ts`
- `AGENTS.md` §3

---

### Task 1: `RuleSafetyProfile.skillMount` and `SafetyGuard` root-owned validation

**Files:**
- Modify: `Sources/AICleanerCore/Models/ScanRule.swift` (`RuleSafetyProfile`, lines 22–30)
- Modify: `Sources/AICleanerCore/Rules/SafetyGuard.swift` (stored properties, `init`, private `validateTarget` at ~line 230)
- Test: `Tests/AICleanerCoreTests/SafetyGuardTests.swift`

**Interfaces:**
- Produces:
  - `RuleSafetyProfile.skillMount`
  - `SafetyGuard.init(platform:homeDirectory:skillMountRoots: Set<String> = [])`
  - `SafetyGuard.withSkillMountRoots(_ roots: Set<String>) -> SafetyGuard`
  - `SafetyGuard.skillMountRootKeys(from sources: [ResolvedInventorySource], platform: any PlatformAdapter) -> Set<String>` (static; `kind == .skillsRoot && allowsCleanup`; keys are `PlatformPath.comparisonKey(PlatformPath.normalize(url), caseInsensitive:)`)
  - New block keys: `safety.skillMount.outsideRoot`, `safety.skillMount.notDangling`

- [ ] **Step 1: Write the failing tests**

Append inside the existing `SafetyGuardTests` class in `Tests/AICleanerCoreTests/SafetyGuardTests.swift`. Check the file's imports first: `SafetyGuardTests.swift` must `import AICleanerCore` (it already does) and, for the Windows-only junction test, `#if os(Windows) import CPlatformSupport #endif` — copy that pattern from `Tests/AICleanerCoreTests/PlatformAdapterTests.swift:4-6` if not present.

```swift
    // MARK: - .skillMount (M1.5)

    private func makeSkillMountFixture() throws -> TestSandbox {
        let sandbox = try TestSandbox(prefix: "SkillMountGuard")
        _ = try sandbox.createDirectory(relativeToHome: ".agents/skills/live-skill")
        let skillsRoot = try sandbox.createDirectory(relativeToHome: ".trae/skills")
        _ = try sandbox.createDirectory(relativeToHome: ".trae/skills/real-dir")
        try FileManager.default.createSymbolicLink(
            atPath: skillsRoot.appendingPathComponent("dangling").path,
            withDestinationPath: "../../.agents/skills/missing-skill"
        )
        try FileManager.default.createSymbolicLink(
            atPath: skillsRoot.appendingPathComponent("live-skill").path,
            withDestinationPath: "../../.agents/skills/live-skill"
        )
        try FileManager.default.createSymbolicLink(
            atPath: sandbox.homeURL.appendingPathComponent("outside-link").path,
            withDestinationPath: ".agents/skills/missing-too"
        )
        return sandbox
    }

    private func traeRootKey(_ sandbox: TestSandbox, _ platform: any PlatformAdapter) -> Set<String> {
        [PlatformPath.comparisonKey(
            PlatformPath.normalize(sandbox.homeURL.appendingPathComponent(".trae/skills", isDirectory: true)),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )]
    }

    func testSkillMountAllowsDanglingLinkInsideRootOnPosix() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let decision = SafetyGuard(platform: platform)
            .withSkillMountRoots(traeRootKey(sandbox, platform))
            .validateTarget(sandbox.homeURL.appendingPathComponent(".trae/skills/dangling"), safetyProfile: .skillMount)
        XCTAssertTrue(decision.isAllowed, "expected allowed, got \(String(describing: decision.blockReason))")
        #endif
    }

    func testSkillMountRejectsWhenRootsEmpty() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let decision = SafetyGuard(platform: HostPlatformAdapter.shared)
            .validateTarget(sandbox.homeURL.appendingPathComponent(".trae/skills/dangling"), safetyProfile: .skillMount)
        XCTAssertEqual(decision.localizedReason?.key, "safety.skillMount.outsideRoot")
        #endif
    }

    func testSkillMountRejectsLinkOutsideRoot() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let decision = SafetyGuard(platform: platform)
            .withSkillMountRoots(traeRootKey(sandbox, platform))
            .validateTarget(sandbox.homeURL.appendingPathComponent("outside-link"), safetyProfile: .skillMount)
        XCTAssertEqual(decision.localizedReason?.key, "safety.skillMount.outsideRoot")
        #endif
    }

    func testSkillMountRejectsLiveTargetLink() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let decision = SafetyGuard(platform: platform)
            .withSkillMountRoots(traeRootKey(sandbox, platform))
            .validateTarget(sandbox.homeURL.appendingPathComponent(".trae/skills/live-skill"), safetyProfile: .skillMount)
        XCTAssertEqual(decision.localizedReason?.key, "safety.skillMount.notDangling")
        #endif
    }

    func testSkillMountTreatsRealDirectoriesLikeStandard() throws {
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let guard_ = SafetyGuard(platform: platform).withSkillMountRoots(traeRootKey(sandbox, platform))
        let dir = sandbox.homeURL.appendingPathComponent(".trae/skills/real-dir", isDirectory: true)
        let viaSkillMount = guard_.validateTarget(dir, safetyProfile: .skillMount)
        let viaStandard = guard_.validateTarget(dir, safetyProfile: .standard)
        XCTAssertEqual(viaSkillMount.isAllowed, viaStandard.isAllowed)
        XCTAssertEqual(viaSkillMount.blockReason, viaStandard.blockReason)
    }

    func testSkillMountAlwaysRejectsReparsePointsOnWindows() throws {
        #if os(Windows)
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let target = try sandbox.createDirectory(relativeToHome: "elsewhere")
        let junction = sandbox.homeURL.appendingPathComponent(".trae/skills/j", isDirectory: true)
        XCTAssertTrue(aicl_windows_create_junction(
            PlatformPath.fileSystemPath(for: junction),
            PlatformPath.fileSystemPath(for: target)
        ))
        let decision = SafetyGuard(platform: platform)
            .withSkillMountRoots(traeRootKey(sandbox, platform))
            .validateTarget(junction, safetyProfile: .skillMount)
        XCTAssertEqual(decision.localizedReason?.key, "safety.windows.reparseProtected")
        #else
        throw XCTSkip("Windows-only reparse-point protection")
        #endif
    }
```

- [ ] **Step 2: Run to verify failure**

Run: `swift test --filter "SafetyGuardTests/testSkillMount"`
Expected: FAIL to compile (`type 'RuleSafetyProfile' has no member 'skillMount'`, `value of type 'SafetyGuard' has no member 'withSkillMountRoots'`).

- [ ] **Step 3: Add the enum case**

In `Sources/AICleanerCore/Models/ScanRule.swift`, inside `RuleSafetyProfile`, after `case repoWorktree`:

```swift
    /// 仅用于「技能与 MCP」盘点清理：放行已校验 skills 根下、目标已不存在的悬空符号链接本身（macOS / Linux）。
    /// 不跟随链接；Windows 上仍走重解析点保护拒绝。真实目录在该档位下按 `.standard` 原规则处理。
    case skillMount
```

- [ ] **Step 4: Add storage, init parameter, and helpers**

In `Sources/AICleanerCore/Rules/SafetyGuard.swift`:

4a. Add a stored property immediately after `private let lowerCachesPathPrefixes: [String]`:

```swift
    /// 已通过三道闸校验的 skills 根（规范化比较键）。仅 `.skillMount` 档位读取；由 `SidecarServer` 在盘点后注入，
    /// `validateTarget` 不接受调用方传入根路径。空集时 `.skillMount` 对所有链接 fail-closed。
    private let skillMountRoots: Set<String>
```

4b. Change the `init` signature and insert one assignment. The current init starts:

```swift
    public init(platform: any PlatformAdapter = HostPlatformAdapter.shared, homeDirectory: URL? = nil) {
        self.platform = platform
        let resolvedInput = (homeDirectory ?? platform.homeDirectory).standardizedFileURL
        self.homeDirectory = resolvedInput
        self.platformPolicy = PlatformSafetyPolicy(platform: platform, home: resolvedInput)
```

Replace those five lines with:

```swift
    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        homeDirectory: URL? = nil,
        skillMountRoots: Set<String> = []
    ) {
        self.platform = platform
        let resolvedInput = (homeDirectory ?? platform.homeDirectory).standardizedFileURL
        self.homeDirectory = resolvedInput
        self.platformPolicy = PlatformSafetyPolicy(platform: platform, home: resolvedInput)
        self.skillMountRoots = skillMountRoots
```

Leave every line after that untouched.

4c. Immediately after the `init`'s closing brace, add:

```swift
    /// 返回替换了 skills 根集合的重建实例。`SafetyGuard` 是不可变值类型，重建而非原地修改。
    public func withSkillMountRoots(_ roots: Set<String>) -> SafetyGuard {
        SafetyGuard(platform: platform, homeDirectory: homeDirectory, skillMountRoots: roots)
    }

    /// 从已校验的盘点源派生 `.skillMount` 合法根集合：只取 `skillsRoot` 且 `allowsCleanup` 的源。
    public static func skillMountRootKeys(
        from sources: [ResolvedInventorySource],
        platform: any PlatformAdapter
    ) -> Set<String> {
        var keys = Set<String>()
        for source in sources where source.kind == .skillsRoot && source.allowsCleanup {
            keys.insert(PlatformPath.comparisonKey(
                PlatformPath.normalize(source.url),
                caseInsensitive: platform.pathsAreCaseInsensitive
            ))
        }
        return keys
    }
```

- [ ] **Step 5: Implement the `.skillMount` branch**

5a. In the private `validateTarget(_:allowUserOverride:safetyProfile:)` (currently line ~230), find:

```swift
        let pathCheck = validateBasePath(url, allowHomeSubdirectoryRoots: false, allowUserOverride: allowUserOverride)
        guard pathCheck.isAllowed else { return pathCheck }

        let identity = try? platform.identity(at: url)
```

Insert between the `guard` line and `let identity`:

```swift
        if safetyProfile == .skillMount {
            return validateSkillMountTarget(url, allowUserOverride: allowUserOverride)
        }
```

5b. Immediately after that private `validateTarget` function's closing brace, add:

```swift
    /// `.skillMount` 档位：只放行「已校验 skills 根的直接子项」且「目标不存在」的符号链接本身。其余一律按原规则。
    private func validateSkillMountTarget(_ url: URL, allowUserOverride: Bool) -> SafetyDecision {
        // 1. Windows 不放宽重解析点保护。
        if platform.platform == .windows {
            if let identity = try? platform.identity(at: url), identity.kind.isLinkOrReparsePoint {
                return .blocked("Windows 符号链接或重解析点受保护", key: "safety.windows.reparseProtected")
            }
            return validateTarget(url, allowUserOverride: allowUserOverride, safetyProfile: .standard)
        }

        // 2. 链接父目录必须在已校验的根集合内。
        let parentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(url.deletingLastPathComponent()),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        guard skillMountRoots.contains(parentKey) else {
            return .blocked("符号链接不在已校验的 skills 根内", key: "safety.skillMount.outsideRoot")
        }

        guard let identity = try? platform.identity(at: url), identity.kind == .symlink else {
            // 不是符号链接：`.skillMount` 对真实目录不生效，走原规则。
            return validateTarget(url, allowUserOverride: allowUserOverride, safetyProfile: .standard)
        }

        // 3. 只放行悬空链接（readlink 目标不存在）。
        guard let rawTarget = platform.readLink(at: url), !rawTarget.isEmpty else {
            return .blocked("无法读取符号链接目标", key: "safety.skillMount.notDangling")
        }
        let resolvedTarget = Self.resolveSingleHopLinkTarget(rawTarget: rawTarget, linkURL: url)
        if (try? platform.identity(at: resolvedTarget)) != nil {
            return .blocked("符号链接目标仍然存在，不是悬空链接", key: "safety.skillMount.notDangling")
        }

        // 4. 目标路径仍过硬保护（凭据目录、socket 等）。
        let hardCheck = validateHardProtection(path: PlatformPath.normalize(resolvedTarget))
        if !hardCheck.isAllowed { return hardCheck }

        return .allowed
    }

    /// 解析单跳相对/绝对链接目标（不递归展开），与 `SkillInventoryScanner.resolveSingleHopTarget` 语义一致。
    static func resolveSingleHopLinkTarget(rawTarget: String, linkURL: URL) -> URL {
        let normalizedTarget: String
        if PlatformPath.isAbsolute(rawTarget) {
            normalizedTarget = PlatformPath.normalize(rawTarget)
        } else {
            let parentNorm = PlatformPath.normalize(linkURL.deletingLastPathComponent())
            let joined = parentNorm.hasSuffix("/") ? "\(parentNorm)\(rawTarget)" : "\(parentNorm)/\(rawTarget)"
            normalizedTarget = PlatformPath.normalize(joined)
        }
        return URL(fileURLWithPath: normalizedTarget).standardizedFileURL
    }
```

Note: `validateHardProtection(path:)` on a **non-existent** path is fine — it is a pure name-based check (see its implementation around line 497); it does not touch the filesystem.

- [ ] **Step 6: Run the whole SafetyGuard suite**

Run: `swift test --filter "SafetyGuardTests"`
Expected: PASS. All pre-existing tests must still pass (`skillMountRoots` defaults to `[]`; nothing else uses `.skillMount`).

- [ ] **Step 7: Commit**

```bash
git add Sources/AICleanerCore/Models/ScanRule.swift Sources/AICleanerCore/Rules/SafetyGuard.swift Tests/AICleanerCoreTests/SafetyGuardTests.swift
git commit -m "feat(safety): add .skillMount profile with SafetyGuard-owned roots for dangling skill links"
```

---

### Task 2: `InventoryCleaner` — plan derivation, pre-check, re-verification, delegation

**Files:**
- Create: `Sources/AICleanerCore/Inventory/InventoryCleaner.swift`
- Modify: `Sources/AICleanerCore/Inventory/InventoryModels.swift` (append at end)
- Modify: `Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift` (lines ~42 and ~512: make `DirMetrics` and `computeDirectoryMetrics` internal)
- Test: `Tests/AICleanerCoreTests/InventoryCleanerTests.swift`

**Interfaces:**
- Consumes: Task 1 (`SafetyGuard.withSkillMountRoots`, `skillMountRootKeys`, `.skillMount`), `InventorySnapshot`, `TrashCleaner`, `FileCleanupSnapshot.capture(at:platform:)`, `SkillInventoryScanner.scan`, `SkillInventoryScanner.computeDirectoryMetrics`, `SkillDedupePlanner.plan`.
- Produces:
  - `public enum PlannedRemovalKind: String, Codable { case duplicateCopy, danglingMount }`
  - `public struct PlannedRemoval: Codable, Equatable, Hashable, Sendable { entryID, groupID, path: String; kind: PlannedRemovalKind; bytes: Int64 }` + memberwise `public init`
  - `public struct SkippedRemoval: Codable, Equatable, Hashable, Sendable { entryID, path, reason: String; reasonMessage: LocalizedMessage }` + memberwise `public init`
  - `public struct PlanGroup: Codable, Equatable, Hashable, Sendable { groupID, name, keptEntryID, keptPath: String }` + memberwise `public init`
  - `public struct InventoryCleanupPlan: Codable, Equatable, Hashable, Sendable { revision: Int; groups: [PlanGroup]; removals: [PlannedRemoval]; skipped: [SkippedRemoval]; totalBytes: Int64 }` + memberwise `public init`
  - `public enum InventoryCleanerError: Error, Equatable { case invalidEntryIDs([String]); case premiseFailed(reason: String, message: LocalizedMessage) }`
  - `public struct PreparedInventoryCleanup: Sendable { token: String; revision: Int; sortedEntryIDs: [String]; plan: InventoryCleanupPlan }` (internal `preparedEntries: [PreparedEntry]` with `entryID, groupID, url, kind, bytes, expectedContentHash?, capturedSnapshot?`)
  - `public struct InventoryCleaner: Sendable { init(platform:safetyGuard:trashCleaner:); preview(entryIDs:snapshot:sources:) throws -> PreparedInventoryCleanup; precheckSoftProtection(entryIDs:snapshot:) -> [SkippedRemoval]; execute(_:snapshot:sources:) throws -> CleanupResult }`

- [ ] **Step 1: Write the failing tests**

Create `Tests/AICleanerCoreTests/InventoryCleanerTests.swift`:

```swift
import AICleanerCore
import Foundation
import XCTest

private final class InventorySandboxTrashPerformer: TrashPerforming, @unchecked Sendable {
    let mockTrashDir: URL
    private(set) var trashedInputPaths: [String] = []
    init(mockTrashDir: URL) throws {
        self.mockTrashDir = mockTrashDir
        try FileManager.default.createDirectory(at: mockTrashDir, withIntermediateDirectories: true)
    }
    func trashItem(at url: URL) throws -> URL? {
        trashedInputPaths.append(url.standardizedFileURL.path)
        let dest = mockTrashDir.appendingPathComponent("\(UUID().uuidString)-\(url.lastPathComponent)")
        try FileManager.default.moveItem(at: url, to: dest)
        return dest
    }
}

final class InventoryCleanerTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var platform: SandboxPlatformAdapter!
    private var performer: InventorySandboxTrashPerformer!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "InventoryCleanerTests")
        platform = SandboxPlatformAdapter(wrapping: HostPlatformAdapter.shared, homeDirectory: sandbox.homeURL)
        performer = try InventorySandboxTrashPerformer(
            mockTrashDir: sandbox.rootURL.appendingPathComponent("MockTrash", isDirectory: true)
        )
    }

    override func tearDown() {
        sandbox?.cleanup()
    }

    // MARK: - Fixtures

    private func makeSource(_ sourceID: String, _ clientID: String, _ relativePath: String) -> ResolvedInventorySource {
        ResolvedInventorySource(
            sourceID: sourceID,
            clientID: clientID,
            kind: .skillsRoot,
            url: sandbox.homeURL.appendingPathComponent(relativePath, isDirectory: true),
            trust: .builtIn,
            allowsCleanup: true
        )
    }

    @discardableResult
    private func writeSkill(at relativePath: String, name: String) throws -> URL {
        let dir = sandbox.homeURL.appendingPathComponent(relativePath, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data("---\nname: \(name)\ndescription: test\n---\n# \(name)\n".utf8)
            .write(to: dir.appendingPathComponent("SKILL.md"))
        return dir.standardizedFileURL
    }

    private func dupeSources() -> [ResolvedInventorySource] {
        [makeSource("s-claude", "claude-code", ".claude/skills"), makeSource("s-cursor", "cursor", ".cursor/skills")]
    }

    private func makeDuplicateCopies() throws {
        _ = try writeSkill(at: ".claude/skills/dupe", name: "dupe")
        _ = try writeSkill(at: ".cursor/skills/dupe", name: "dupe")
    }

    @discardableResult
    private func makeDanglingLink() throws -> URL {
        _ = try sandbox.createDirectory(relativeToHome: ".agents/skills")
        let trae = try sandbox.createDirectory(relativeToHome: ".trae/skills")
        let link = trae.appendingPathComponent("broken")
        try FileManager.default.createSymbolicLink(atPath: link.path, withDestinationPath: "../../.agents/skills/missing-skill")
        return link.standardizedFileURL
    }

    private func plan(_ sources: [ResolvedInventorySource]) -> InventorySnapshot {
        let scan = SkillInventoryScanner.scan(sources: sources, platform: platform)
        return SkillDedupePlanner.plan(
            scan: scan, sources: sources, platform: platform.platform, keepRule: .keepAgents,
            rejectedSources: [], revision: 1, generatedAt: Date(), mcpServers: []
        )
    }

    /// Builds a cleaner whose SafetyGuard owns `.skillMount` roots derived from `sources`.
    private func makeCleaner(sources: [ResolvedInventorySource]) -> InventoryCleaner {
        let roots = SafetyGuard.skillMountRootKeys(from: sources, platform: platform)
        let guard_ = SafetyGuard(platform: platform).withSkillMountRoots(roots)
        let trash = TrashCleaner(platform: platform, safetyGuard: guard_, performer: performer)
        return InventoryCleaner(platform: platform, safetyGuard: guard_, trashCleaner: trash)
    }

    private func dupeGroup(_ snapshot: InventorySnapshot, name: String = "dupe") throws -> SkillDedupeGroup {
        try XCTUnwrap(snapshot.skillGroups.first { $0.kind == .duplicateCopies && $0.name == name })
    }

    private func entityPath(_ snapshot: InventorySnapshot, _ entryID: String) throws -> String {
        try XCTUnwrap(snapshot.skillEntities.first { $0.entryID == entryID }?.path)
    }

    // MARK: - preview: ID validation

    func testPreviewRejectsKeptAndUnknownIDs() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        XCTAssertEqual(group.removableEntityIDs.count, 1)
        let cleaner = makeCleaner(sources: sources)
        let keptID = try XCTUnwrap(group.keptEntityID)

        XCTAssertThrowsError(try cleaner.preview(entryIDs: [keptID], snapshot: snapshot, sources: sources)) { error in
            guard case InventoryCleanerError.invalidEntryIDs(let ids) = error else { return XCTFail("expected invalidEntryIDs, got \(error)") }
            XCTAssertEqual(ids, [keptID])
        }
        XCTAssertThrowsError(try cleaner.preview(entryIDs: ["does-not-exist"], snapshot: snapshot, sources: sources)) { error in
            guard case InventoryCleanerError.invalidEntryIDs(let ids) = error else { return XCTFail("expected invalidEntryIDs, got \(error)") }
            XCTAssertEqual(ids, ["does-not-exist"])
        }
    }

    func testPreviewRejectsEmptyAndDuplicateIDs() throws {
        let sources = dupeSources()
        _ = try makeDanglingLink()
        let all = sources + [makeSource("s-trae", "trae", ".trae/skills")]
        let snapshot = plan(all)
        let cleaner = makeCleaner(sources: all)
        XCTAssertThrowsError(try cleaner.preview(entryIDs: [], snapshot: snapshot, sources: all))
        #if !os(Windows)
        let id = try XCTUnwrap(snapshot.unlinkedMounts.first { $0.removable }?.entryID)
        XCTAssertThrowsError(try cleaner.preview(entryIDs: [id, id], snapshot: snapshot, sources: all)) { error in
            guard case InventoryCleanerError.invalidEntryIDs(let ids) = error else { return XCTFail("expected invalidEntryIDs, got \(error)") }
            XCTAssertEqual(ids, [id])
        }
        #endif
    }

    // MARK: - preview: soft-protection pre-check

    func testPrecheckPutsTopLevelSoftProtectedCopyInSkipped() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)
        // Add a top-level file that hits soft protection AFTER the snapshot was taken.
        let removableURL = URL(fileURLWithPath: try entityPath(snapshot, removableID), isDirectory: true)
        try Data("user memory".utf8).write(to: removableURL.appendingPathComponent("memory.md"))

        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)
        XCTAssertEqual(prepared.plan.removals, [], "soft-protected copy must not be in removals")
        XCTAssertEqual(prepared.plan.skipped.map(\.entryID), [removableID])
        XCTAssertEqual(prepared.plan.totalBytes, 0)
    }

    // MARK: - preview: plan shape

    func testPreviewPlanShape() throws {
        try makeDuplicateCopies()
        var sources = dupeSources()
        var snapshot = plan(sources)
        #if !os(Windows)
        _ = try makeDanglingLink()
        sources.append(makeSource("s-trae", "trae", ".trae/skills"))
        snapshot = plan(sources)
        #endif
        let group = try dupeGroup(snapshot)
        var ids = group.removableEntityIDs
        #if !os(Windows)
        ids.append(try XCTUnwrap(snapshot.unlinkedMounts.first { $0.kind == .dangling && $0.removable }?.entryID))
        #endif
        let prepared = try makeCleaner(sources: sources).preview(entryIDs: ids, snapshot: snapshot, sources: sources)

        XCTAssertFalse(prepared.token.isEmpty)
        XCTAssertEqual(prepared.sortedEntryIDs, ids.sorted())
        XCTAssertEqual(prepared.plan.revision, 1)
        XCTAssertEqual(prepared.plan.removals.map(\.entryID), ids)
        XCTAssertEqual(prepared.plan.removals.filter { $0.kind == .duplicateCopy }.count, 1)
        XCTAssertEqual(prepared.plan.removals.first { $0.kind == .duplicateCopy }?.groupID, group.groupID)
        XCTAssertEqual(prepared.plan.groups.map(\.groupID), [group.groupID])
        XCTAssertEqual(prepared.plan.groups.first?.keptEntryID, group.keptEntityID)
        #if !os(Windows)
        let mount = try XCTUnwrap(prepared.plan.removals.first { $0.kind == .danglingMount })
        XCTAssertEqual(mount.bytes, 0)
        XCTAssertEqual(mount.groupID, "dangling:\(mount.entryID)")
        #endif
        XCTAssertEqual(prepared.plan.totalBytes, prepared.plan.removals.map(\.bytes).reduce(0, +))
    }

    // MARK: - execute: A-class aborts (zero moves)

    func testExecuteAbortsWhenRevisionDiffers() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let id = try XCTUnwrap(dupeGroup(snapshot).removableEntityIDs.first)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [id], snapshot: snapshot, sources: sources)

        let newer = SkillDedupePlanner.plan(
            scan: SkillInventoryScanner.scan(sources: sources, platform: platform),
            sources: sources, platform: platform.platform, keepRule: .keepAgents,
            rejectedSources: [], revision: 2, generatedAt: Date(), mcpServers: []
        )
        XCTAssertThrowsError(try cleaner.execute(prepared, snapshot: newer, sources: sources)) { error in
            guard case InventoryCleanerError.premiseFailed = error else { return XCTFail("expected premiseFailed, got \(error)") }
        }
        XCTAssertTrue(performer.trashedInputPaths.isEmpty, "A-class abort must not move any file")
    }

    func testExecuteAbortsWhenKeptCopyVanishes() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: group.removableEntityIDs, snapshot: snapshot, sources: sources)

        let keptPath = try entityPath(snapshot, try XCTUnwrap(group.keptEntityID))
        try FileManager.default.removeItem(at: URL(fileURLWithPath: keptPath))
        XCTAssertThrowsError(try cleaner.execute(prepared, snapshot: snapshot, sources: sources)) { error in
            guard case InventoryCleanerError.premiseFailed = error else { return XCTFail("expected premiseFailed, got \(error)") }
        }
        XCTAssertTrue(performer.trashedInputPaths.isEmpty)
    }

    func testExecuteAbortsWhenCandidateGainsDependent() throws {
        try makeDuplicateCopies()
        let sources = dupeSources()
        let snapshot = plan(sources)
        let group = try dupeGroup(snapshot)
        let removableID = try XCTUnwrap(group.removableEntityIDs.first)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [removableID], snapshot: snapshot, sources: sources)

        // A new symlink in a newly declared skills root now points at the removable copy.
        let removablePath = try entityPath(snapshot, removableID)
        _ = try sandbox.createDirectory(relativeToHome: ".trae/skills")
        try FileManager.default.createSymbolicLink(
            atPath: sandbox.homeURL.appendingPathComponent(".trae/skills/new-dependent").path,
            withDestinationPath: removablePath
        )
        let sourcesWithTrae = sources + [makeSource("s-trae", "trae", ".trae/skills")]
        XCTAssertThrowsError(try cleaner.execute(prepared, snapshot: snapshot, sources: sourcesWithTrae)) { error in
            guard case InventoryCleanerError.premiseFailed = error else { return XCTFail("expected premiseFailed, got \(error)") }
        }
        XCTAssertTrue(performer.trashedInputPaths.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: removablePath))
    }

    // MARK: - execute: B-class skips only the drifted item

    func testExecuteSkipsOnlyTheDriftedCopy() throws {
        try makeDuplicateCopies()
        _ = try writeSkill(at: ".claude/skills/other", name: "other")
        _ = try writeSkill(at: ".cursor/skills/other", name: "other")
        let sources = dupeSources()
        let snapshot = plan(sources)
        let ids = snapshot.skillGroups.filter { $0.kind == .duplicateCopies }.flatMap(\.removableEntityIDs)
        XCTAssertEqual(ids.count, 2)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: ids, snapshot: snapshot, sources: sources)

        let driftedPath = try entityPath(snapshot, ids[0])
        try Data("changed after preview".utf8).write(to: URL(fileURLWithPath: driftedPath).appendingPathComponent("SKILL.md"))

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertEqual(result.trashedItems.count, 1, "non-drifted copy must still be trashed")
        XCTAssertEqual(result.failedItems.map { $0.item.url.path }, [URL(fileURLWithPath: driftedPath).path])
        XCTAssertEqual(performer.trashedInputPaths.count, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: driftedPath))
    }

    // MARK: - execute: dangling link (POSIX)

    func testExecuteTrashesDanglingLinkItselfOnly() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        _ = try makeDanglingLink()
        let sources = [makeSource("s-trae", "trae", ".trae/skills")]
        let snapshot = plan(sources)
        let id = try XCTUnwrap(snapshot.unlinkedMounts.first { $0.kind == .dangling && $0.removable }?.entryID)
        let cleaner = makeCleaner(sources: sources)
        let prepared = try cleaner.preview(entryIDs: [id], snapshot: snapshot, sources: sources)

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertEqual(result.trashedItems.count, 1)
        XCTAssertEqual(result.freedBytes, 0, "removing a link frees no space")
        XCTAssertFalse(FileManager.default.fileExists(atPath: sandbox.homeURL.appendingPathComponent(".trae/skills/broken").path))
        #endif
    }

    func testExecuteRejectsDanglingLinkWhenGuardHasNoRoots() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        _ = try makeDanglingLink()
        let sources = [makeSource("s-trae", "trae", ".trae/skills")]
        let snapshot = plan(sources)
        let id = try XCTUnwrap(snapshot.unlinkedMounts.first { $0.kind == .dangling && $0.removable }?.entryID)
        // Guard WITHOUT roots → .skillMount must fail-closed.
        let guard_ = SafetyGuard(platform: platform)
        let trash = TrashCleaner(platform: platform, safetyGuard: guard_, performer: performer)
        let cleaner = InventoryCleaner(platform: platform, safetyGuard: guard_, trashCleaner: trash)
        let prepared = try cleaner.preview(entryIDs: [id], snapshot: snapshot, sources: sources)

        let result = try cleaner.execute(prepared, snapshot: snapshot, sources: sources)
        XCTAssertTrue(result.trashedItems.isEmpty)
        XCTAssertTrue(performer.trashedInputPaths.isEmpty)
        XCTAssertEqual(result.skippedProtectedItems.count, 1)
        XCTAssertEqual(result.skippedProtectedItems.first?.reasonMessage?.key, "safety.skillMount.outsideRoot")
        #endif
    }
}
```

- [ ] **Step 2: Run to verify failure**

Run: `swift test --filter InventoryCleanerTests`
Expected: FAIL to compile (`cannot find 'InventoryCleaner' in scope`, `cannot find 'InventoryCleanerError' in scope`).

- [ ] **Step 3: Add plan models**

Append at the end of `Sources/AICleanerCore/Inventory/InventoryModels.swift`:

```swift

// MARK: - M1.5 cleanup plan

public enum PlannedRemovalKind: String, Codable, Equatable, Hashable, Sendable {
    /// A real-directory duplicate copy (the kept copy stays in place).
    case duplicateCopy
    /// A dangling symlink mount; only the link itself is removed, no bytes are freed.
    case danglingMount
}

public struct PlannedRemoval: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let groupID: String
    public let path: String
    public let kind: PlannedRemovalKind
    public let bytes: Int64

    public init(entryID: String, groupID: String, path: String, kind: PlannedRemovalKind, bytes: Int64) {
        self.entryID = entryID
        self.groupID = groupID
        self.path = path
        self.kind = kind
        self.bytes = bytes
    }
}

public struct SkippedRemoval: Codable, Equatable, Hashable, Sendable {
    public let entryID: String
    public let path: String
    public let reason: String
    public let reasonMessage: LocalizedMessage

    public init(entryID: String, path: String, reason: String, reasonMessage: LocalizedMessage) {
        self.entryID = entryID
        self.path = path
        self.reason = reason
        self.reasonMessage = reasonMessage
    }
}

public struct PlanGroup: Codable, Equatable, Hashable, Sendable {
    public let groupID: String
    public let name: String
    public let keptEntryID: String
    public let keptPath: String

    public init(groupID: String, name: String, keptEntryID: String, keptPath: String) {
        self.groupID = groupID
        self.name = name
        self.keptEntryID = keptEntryID
        self.keptPath = keptPath
    }
}

public struct InventoryCleanupPlan: Codable, Equatable, Hashable, Sendable {
    public let revision: Int
    public let groups: [PlanGroup]
    public let removals: [PlannedRemoval]
    public let skipped: [SkippedRemoval]
    public let totalBytes: Int64

    public init(revision: Int, groups: [PlanGroup], removals: [PlannedRemoval], skipped: [SkippedRemoval], totalBytes: Int64) {
        self.revision = revision
        self.groups = groups
        self.removals = removals
        self.skipped = skipped
        self.totalBytes = totalBytes
    }
}
```

- [ ] **Step 4: Expose `DirMetrics` and `computeDirectoryMetrics`**

In `Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift`:

- Line ~42: change `    private struct DirMetrics {` to `    struct DirMetrics {`
- Line ~512: change `    private static func computeDirectoryMetrics(` to `    static func computeDirectoryMetrics(`

Nothing else changes; `InventoryCleaner` lives in the same module, so no `@testable` import is needed.

- [ ] **Step 5: Implement `InventoryCleaner.swift`**

Create `Sources/AICleanerCore/Inventory/InventoryCleaner.swift`:

```swift
import Foundation

public enum InventoryCleanerError: Error, Equatable {
    /// Some IDs are unknown, not `removable`, empty, or duplicated. The payload lists the offending IDs (sorted).
    case invalidEntryIDs([String])
    /// A plan premise no longer holds (revision / kept copy / dependents). Nothing has been moved.
    case premiseFailed(reason: String, message: LocalizedMessage)
}

/// Immutable, token-bound plan produced by `preview` and consumed by `execute`.
public struct PreparedInventoryCleanup: Sendable {
    public let token: String
    public let revision: Int
    public let sortedEntryIDs: [String]
    public let plan: InventoryCleanupPlan

    struct PreparedEntry: Sendable {
        let entryID: String
        let groupID: String
        let url: URL
        let kind: PlannedRemovalKind
        let bytes: Int64
        let expectedContentHash: String?
        let capturedSnapshot: FileCleanupSnapshot?
    }

    let preparedEntries: [PreparedEntry]

    init(token: String, revision: Int, sortedEntryIDs: [String], plan: InventoryCleanupPlan, preparedEntries: [PreparedEntry]) {
        self.token = token
        self.revision = revision
        self.sortedEntryIDs = sortedEntryIDs
        self.plan = plan
        self.preparedEntries = preparedEntries
    }
}

public struct InventoryCleaner: Sendable {
    public static let clientID = "inventory"
    public static let ruleID = "inventory.skill-dedupe"

    private let platform: any PlatformAdapter
    private let safetyGuard: SafetyGuard
    private let trashCleaner: TrashCleaner

    public init(platform: any PlatformAdapter, safetyGuard: SafetyGuard, trashCleaner: TrashCleaner) {
        self.platform = platform
        self.safetyGuard = safetyGuard
        self.trashCleaner = trashCleaner
    }

    // MARK: - Preview

    public func preview(
        entryIDs: [String],
        snapshot: InventorySnapshot,
        sources: [ResolvedInventorySource]
    ) throws -> PreparedInventoryCleanup {
        guard !entryIDs.isEmpty else { throw InventoryCleanerError.invalidEntryIDs([]) }
        let uniqueIDs = Set(entryIDs)
        let duplicates = entryIDs.filter { id in entryIDs.filter { $0 == id }.count > 1 }
        guard duplicates.isEmpty else { throw InventoryCleanerError.invalidEntryIDs(Array(Set(duplicates)).sorted()) }

        let candidates = try eligibleCandidates(for: uniqueIDs, snapshot: snapshot)
        let skipped = precheckSoftProtection(entryIDs: Array(uniqueIDs).sorted(), snapshot: snapshot)
        let skippedIDs = Set(skipped.map(\.entryID))

        let preparedEntries: [PreparedInventoryCleanup.PreparedEntry] = candidates
            .filter { !skippedIDs.contains($0.entryID) }
            .map { candidate in
                PreparedInventoryCleanup.PreparedEntry(
                    entryID: candidate.entryID,
                    groupID: candidate.groupID,
                    url: URL(fileURLWithPath: candidate.path),
                    kind: candidate.kind,
                    bytes: candidate.bytes,
                    expectedContentHash: candidate.kind == .duplicateCopy ? candidate.contentHash : nil,
                    capturedSnapshot: FileCleanupSnapshot.capture(at: URL(fileURLWithPath: candidate.path), platform: platform)
                )
            }
        let removals = preparedEntries.map {
            PlannedRemoval(entryID: $0.entryID, groupID: $0.groupID, path: PlatformPath.fileSystemPath(for: $0.url), kind: $0.kind, bytes: $0.bytes)
        }
        let groups = buildGroups(for: removals, snapshot: snapshot)
        let plan = InventoryCleanupPlan(
            revision: snapshot.revision,
            groups: groups,
            removals: removals,
            skipped: skipped,
            totalBytes: removals.map(\.bytes).reduce(0, +)
        )
        return PreparedInventoryCleanup(
            token: UUID().uuidString,
            revision: snapshot.revision,
            sortedEntryIDs: Array(uniqueIDs).sorted(),
            plan: plan,
            preparedEntries: preparedEntries
        )
    }

    /// Top-level soft-protection pre-check (the directory itself + its direct children only, non-recursive).
    /// Reports entries `TrashCleaner` would reject so the UI can show them before confirmation. This is informational:
    /// `TrashCleaner` still runs its full recursive check at execute time.
    public func precheckSoftProtection(entryIDs: [String], snapshot: InventorySnapshot) -> [SkippedRemoval] {
        let entitiesByID = Dictionary(snapshot.skillEntities.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        var skipped: [SkippedRemoval] = []
        for id in entryIDs {
            guard let entity = entitiesByID[id], entity.removable else { continue }
            let url = URL(fileURLWithPath: entity.path, isDirectory: true)
            if let reason = safetyGuard.validateEntry(url: url, isDirectory: true).blockReason {
                skipped.append(SkippedRemoval(entryID: id, path: entity.path, reason: reason,
                                              reasonMessage: LocalizedMessage(key: "inventory.cleanup.softProtected",
                                                                              params: ["reason": .string(reason)])))
                continue
            }
            for child in (try? platform.contentsOfDirectory(at: url)) ?? [] {
                let isDir = (try? platform.identity(at: child))?.kind == .directory
                if let reason = safetyGuard.validateEntry(url: child, isDirectory: isDir).blockReason {
                    skipped.append(SkippedRemoval(entryID: id, path: entity.path,
                                                  reason: "\(child.lastPathComponent): \(reason)",
                                                  reasonMessage: LocalizedMessage(key: "inventory.cleanup.softProtectedChild",
                                                                                  params: ["name": .string(child.lastPathComponent),
                                                                                           "reason": .string(reason)])))
                    break
                }
            }
        }
        return skipped
    }

    // MARK: - Execute

    /// Re-verifies the plan and performs the cleanup.
    /// A-class (premise) failures throw before any file moves; B-class (per-item drift) failures are reported
    /// through `CleanupResult.failedItems` while the remaining items proceed.
    public func execute(
        _ prepared: PreparedInventoryCleanup,
        snapshot: InventorySnapshot,
        sources: [ResolvedInventorySource]
    ) throws -> CleanupResult {
        // A1: revision must match the snapshot the plan was built from.
        guard prepared.revision == snapshot.revision else {
            throw InventoryCleanerError.premiseFailed(
                reason: "盘点结果已更新，请重新预览",
                message: LocalizedMessage(key: "inventory.cleanup.staleRevision")
            )
        }

        // Re-enumerate every declared root once; used by A2 and A3.
        let freshScan = SkillInventoryScanner.scan(sources: sources, platform: platform)
        let fresh = SkillDedupePlanner.plan(
            scan: freshScan, sources: sources, platform: platform.platform, keepRule: .keepAgents,
            rejectedSources: [], revision: snapshot.revision, generatedAt: Date(), mcpServers: []
        )

        // A2: every kept copy must still exist with the same entity key and content.
        for group in prepared.plan.groups {
            let plannedKept = snapshot.skillEntities.first { $0.entryID == group.keptEntryID }
            let freshKept = fresh.skillEntities.first { $0.entryID == group.keptEntryID }
            guard let plannedKept, let freshKept else {
                throw InventoryCleanerError.premiseFailed(
                    reason: "保留项已不存在，请重新盘点",
                    message: LocalizedMessage(key: "inventory.cleanup.keptVanished")
                )
            }
            if freshKept.entityKey != plannedKept.entityKey || freshKept.contentHash != plannedKept.contentHash {
                throw InventoryCleanerError.premiseFailed(
                    reason: "保留项内容已变化，请重新盘点",
                    message: LocalizedMessage(key: "inventory.cleanup.keptChanged")
                )
            }
        }

        // A3: every planned duplicate-copy removal must still have zero dependents.
        for entry in prepared.preparedEntries where entry.kind == .duplicateCopy {
            if let freshEntity = fresh.skillEntities.first(where: { $0.entryID == entry.entryID }), !freshEntity.mounts.isEmpty {
                throw InventoryCleanerError.premiseFailed(
                    reason: "候选副本已被其他挂载依赖，请重新盘点",
                    message: LocalizedMessage(key: "inventory.cleanup.dependentAppeared")
                )
            }
        }

        // B-class: per-item drift → skip that item only.
        // B4 reuses `skillMountRootKeys`: a removable real-dir candidate always originates from an `allowsCleanup` source.
        let declaredRootKeys = SafetyGuard.skillMountRootKeys(from: sources, platform: platform)
        var items: [CleanableItem] = []
        var failures: [CleanupFailure] = []
        for entry in prepared.preparedEntries {
            let item = makeCleanableItem(for: entry)
            if let drift = itemDriftReason(entry, declaredRootKeys: declaredRootKeys) {
                failures.append(CleanupFailure(item: item, reason: drift.reason, reasonMessage: drift.message))
            } else {
                items.append(item)
            }
        }

        let base = trashCleaner.trash(items: items)
        guard !failures.isEmpty else { return base }
        return CleanupResult(
            trashedItems: base.trashedItems,
            skippedProtectedItems: base.skippedProtectedItems,
            failedItems: base.failedItems + failures,
            freedBytes: base.freedBytes,
            completedAt: base.completedAt,
            sessionGuard: base.sessionGuard
        )
    }

    // MARK: - Private

    private struct Candidate {
        let entryID: String
        let groupID: String
        let path: String
        let kind: PlannedRemovalKind
        let bytes: Int64
        let contentHash: String?
    }

    private func eligibleCandidates(for ids: Set<String>, snapshot: InventorySnapshot) throws -> [Candidate] {
        var candidates: [Candidate] = []
        var invalid: [String] = []
        let entitiesByID = Dictionary(snapshot.skillEntities.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        let unlinkedByID = Dictionary(snapshot.unlinkedMounts.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        for id in ids.sorted() {
            if let entity = entitiesByID[id], entity.removable {
                let groupID = snapshot.skillGroups.first { $0.removableEntityIDs.contains(id) }?.groupID ?? "standalone:\(id)"
                candidates.append(Candidate(entryID: id, groupID: groupID, path: entity.path, kind: .duplicateCopy,
                                            bytes: entity.reclaimableBytes, contentHash: entity.contentHash))
            } else if let mount = unlinkedByID[id], mount.kind == .dangling, mount.removable {
                candidates.append(Candidate(entryID: id, groupID: "dangling:\(id)", path: mount.path, kind: .danglingMount,
                                            bytes: 0, contentHash: nil))
            } else {
                invalid.append(id)
            }
        }
        guard invalid.isEmpty else { throw InventoryCleanerError.invalidEntryIDs(invalid) }
        return candidates
    }

    private func buildGroups(for removals: [PlannedRemoval], snapshot: InventorySnapshot) -> [PlanGroup] {
        let groupIDs = Set(removals.filter { $0.kind == .duplicateCopy }.map(\.groupID))
        let entitiesByID = Dictionary(snapshot.skillEntities.map { ($0.entryID, $0) }, uniquingKeysWith: { first, _ in first })
        return groupIDs.sorted().compactMap { groupID in
            guard let group = snapshot.skillGroups.first(where: { $0.groupID == groupID }),
                  let keptID = group.keptEntityID,
                  let keptPath = entitiesByID[keptID]?.path else { return nil }
            return PlanGroup(groupID: groupID, name: group.name, keptEntryID: keptID, keptPath: keptPath)
        }
    }

    private func itemDriftReason(
        _ entry: PreparedInventoryCleanup.PreparedEntry,
        declaredRootKeys: Set<String>
    ) -> (reason: String, message: LocalizedMessage)? {
        let url = entry.url
        guard let identity = try? platform.identity(at: url) else {
            return ("条目不存在或已被外部移除", LocalizedMessage(key: "core.cleanup.missingOrRemoved"))
        }
        // B4: still a direct child of a declared skills root.
        let parentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(url.deletingLastPathComponent()),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        if !declaredRootKeys.contains(parentKey) {
            return ("条目已不在 skills 根内，请重新盘点", LocalizedMessage(key: "inventory.cleanup.outsideRoot"))
        }
        switch entry.kind {
        case .duplicateCopy:
            guard identity.kind == .directory else {
                return ("条目类型已变化，请重新盘点", LocalizedMessage(key: "inventory.cleanup.kindChanged"))
            }
            if let expected = entry.expectedContentHash {
                let metrics = SkillInventoryScanner.computeDirectoryMetrics(rootURL: url, platform: platform, isCancelled: { false })
                if metrics.contentHash != expected {
                    return ("条目内容已变化，请重新盘点", LocalizedMessage(key: "core.cleanup.itemModified"))
                }
            }
        case .danglingMount:
            guard identity.kind == .symlink else {
                return ("条目类型已变化，请重新盘点", LocalizedMessage(key: "inventory.cleanup.kindChanged"))
            }
            guard let target = platform.readLink(at: url), !target.isEmpty,
                  (try? platform.identity(at: SafetyGuard.resolveSingleHopLinkTarget(rawTarget: target, linkURL: url))) == nil else {
                return ("悬空链接目标已变化，请重新盘点", LocalizedMessage(key: "inventory.cleanup.linkTargetChanged"))
            }
        }
        return nil
    }

    private func makeCleanableItem(for entry: PreparedInventoryCleanup.PreparedEntry) -> CleanableItem {
        CleanableItem(
            clientID: Self.clientID,
            clientName: "技能与 MCP",
            ruleID: Self.ruleID,
            displayName: entry.url.lastPathComponent,
            fileName: entry.url.lastPathComponent,
            url: entry.url,
            category: .custom,
            recommendation: .reviewSuggested,
            safetyNote: "",
            sizeBytes: entry.bytes,
            fileCount: 0,
            modifiedAt: Date(),
            isDirectory: entry.kind == .duplicateCopy,
            isCustom: true,
            cleanupSnapshot: entry.capturedSnapshot,
            displayNameMessage: LocalizedMessage(key: "inventory.cleanup.displayName", params: ["name": .string(entry.url.lastPathComponent)]),
            safetyProfile: entry.kind == .danglingMount ? .skillMount : .standard
        )
    }
}
```

- [ ] **Step 6: Run the tests**

Run: `swift test --filter InventoryCleanerTests`
Expected: PASS for all 10 tests (the two dangling-link tests are skipped on Windows).

- [ ] **Step 7: Commit**

```bash
git add Sources/AICleanerCore/Inventory/InventoryCleaner.swift Sources/AICleanerCore/Inventory/InventoryModels.swift Sources/AICleanerCore/Inventory/SkillInventoryScanner.swift Tests/AICleanerCoreTests/InventoryCleanerTests.swift
git commit -m "feat(inventory): add InventoryCleaner with ID-bound preview, soft-protection pre-check, and two-tier re-verification"
```

---

### Task 3: Protocol schema + fixtures

**Files:**
- Create: `protocol/inventory-cleanup-v1.schema.json`
- Modify: `protocol/rpc-v1.schema.json`
- Modify: `protocol/fixtures/rpc-v1-samples.json`
- Test: `apps/desktop/src/rpc/protocol.test.ts`

- [ ] **Step 1: Read the existing conventions (no edits)**

Before writing anything, open `protocol/inventory-v1.schema.json` and `protocol/rpc-v1.schema.json` and note:
1. How `rpc-v1.schema.json` declares per-method params (search for `inventoryListParams` and `inventoryResolvePathParams`) — mirror that structure exactly.
2. Whether `inventory-v1.schema.json` defines `localizedMessage` locally or `$ref`s into `rpc-v1.schema.json` — do the same.
3. The top-level shape of `protocol/fixtures/rpc-v1-samples.json` (is it an array of `{ name, request, response }`?).
4. In `apps/desktop/src/rpc/protocol.test.ts`, how the existing `inventory.list` test loads schemas (`ajv.compile`? `addSchema`?) so the new test reuses the same setup.

- [ ] **Step 2: Write the failing protocol test**

Append to `apps/desktop/src/rpc/protocol.test.ts`, adapting `ajv` / `rpcSchema` / `JsonRpcRequest` to the names already used in the file:

```typescript
  it('validates inventory.preview and inventory.execute requests', () => {
    const valid: JsonRpcRequest[] = [
      { jsonrpc: '2.0', id: 320, method: 'inventory.preview', params: { entryIds: ['abc123'] } },
      { jsonrpc: '2.0', id: 321, method: 'inventory.execute', params: { token: 'tok-1' } },
    ];
    for (const request of valid) {
      expect(ajv.validate(rpcSchema, request)).toBe(true);
    }
    const invalid: JsonRpcRequest[] = [
      { jsonrpc: '2.0', id: 330, method: 'inventory.preview' }, // missing params
      { jsonrpc: '2.0', id: 331, method: 'inventory.preview', params: { entryIds: [] } }, // empty
      { jsonrpc: '2.0', id: 332, method: 'inventory.preview', params: { entryIds: ['a', 'a'] } }, // not unique
      { jsonrpc: '2.0', id: 333, method: 'inventory.preview', params: { entryIds: ['a'], keepRule: 'keepLatest' } }, // extra field
      { jsonrpc: '2.0', id: 334, method: 'inventory.execute', params: {} }, // missing token
      { jsonrpc: '2.0', id: 335, method: 'inventory.execute', params: { token: '' } }, // empty token
      { jsonrpc: '2.0', id: 336, method: 'inventory.execute', params: { token: 't', extra: 1 } }, // extra field
    ];
    for (const request of invalid) {
      expect(ajv.validate(rpcSchema, request)).toBe(false);
    }
  });
```

- [ ] **Step 3: Run to verify failure**

Run: `cd apps/desktop && npx vitest run src/rpc/protocol.test.ts`
Expected: FAIL (method not in enum).

- [ ] **Step 4: Create `protocol/inventory-cleanup-v1.schema.json`**

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "$id": "https://qiyuanjuzheng.github.io/ai-cleaner/protocol/inventory-cleanup-v1.schema.json",
  "title": "inventory.preview / inventory.execute DTOs (v1)",
  "type": "object",
  "additionalProperties": false,
  "required": ["previewResponse", "executeResponse"],
  "properties": {
    "previewResponse": { "$ref": "#/$defs/previewResponse" },
    "executeResponse": { "$ref": "#/$defs/executeResponse" }
  },
  "$defs": {
    "plannedRemovalKind": {
      "type": "string",
      "enum": ["duplicateCopy", "danglingMount"]
    },
    "localizedMessage": {
      "type": "object",
      "additionalProperties": false,
      "required": ["key"],
      "properties": {
        "key": { "type": "string", "minLength": 1 },
        "params": { "type": "object", "additionalProperties": { "type": "string" } }
      }
    },
    "plannedRemoval": {
      "type": "object",
      "additionalProperties": false,
      "required": ["entryId", "groupId", "path", "kind", "bytes"],
      "properties": {
        "entryId": { "type": "string", "minLength": 1 },
        "groupId": { "type": "string", "minLength": 1 },
        "path": { "type": "string", "minLength": 1 },
        "kind": { "$ref": "#/$defs/plannedRemovalKind" },
        "bytes": { "type": "integer", "minimum": 0 }
      }
    },
    "planGroup": {
      "type": "object",
      "additionalProperties": false,
      "required": ["groupId", "name", "keptEntryId", "keptPath"],
      "properties": {
        "groupId": { "type": "string", "minLength": 1 },
        "name": { "type": "string" },
        "keptEntryId": { "type": "string", "minLength": 1 },
        "keptPath": { "type": "string", "minLength": 1 }
      }
    },
    "skippedRemoval": {
      "type": "object",
      "additionalProperties": false,
      "required": ["entryId", "path", "reason", "reasonMessage"],
      "properties": {
        "entryId": { "type": "string", "minLength": 1 },
        "path": { "type": "string", "minLength": 1 },
        "reason": { "type": "string" },
        "reasonMessage": { "$ref": "#/$defs/localizedMessage" }
      }
    },
    "cleanupPlan": {
      "type": "object",
      "additionalProperties": false,
      "required": ["groups", "removals", "skipped"],
      "properties": {
        "groups": { "type": "array", "items": { "$ref": "#/$defs/planGroup" } },
        "removals": { "type": "array", "items": { "$ref": "#/$defs/plannedRemoval" } },
        "skipped": { "type": "array", "items": { "$ref": "#/$defs/skippedRemoval" } }
      }
    },
    "previewResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": ["token", "revision", "plan", "totalBytes"],
      "properties": {
        "token": { "type": "string", "minLength": 1 },
        "revision": { "type": "integer", "minimum": 1 },
        "plan": { "$ref": "#/$defs/cleanupPlan" },
        "totalBytes": { "type": "integer", "minimum": 0 }
      }
    },
    "executeResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": ["result"],
      "properties": {
        "result": { "type": "object" },
        "historyRecord": { "type": "object" },
        "historyError": { "type": "object" }
      }
    }
  }
}
```

If Step 1 showed that `inventory-v1.schema.json` `$ref`s a shared `localizedMessage` instead of defining it locally, replace the local definition with the same `$ref` and keep everything else.

- [ ] **Step 5: Update `rpc-v1.schema.json`**

1. Add `"inventory.preview"` and `"inventory.execute"` to the method enum next to `"inventory.resolvePath"`.
2. Add two param definitions mirroring `inventoryResolvePathParams`' placement:

```json
    "inventoryPreviewParams": {
      "type": "object",
      "additionalProperties": false,
      "required": ["entryIds"],
      "properties": {
        "entryIds": {
          "type": "array",
          "minItems": 1,
          "maxItems": 200,
          "uniqueItems": true,
          "items": { "type": "string", "minLength": 1 }
        }
      }
    },
    "inventoryExecuteParams": {
      "type": "object",
      "additionalProperties": false,
      "required": ["token"],
      "properties": {
        "token": { "type": "string", "minLength": 1 }
      }
    }
```

3. Register both in whatever discriminator structure Step 1 revealed (e.g. an `allOf`/`if-then` mapping method → params).

- [ ] **Step 6: Add fixtures**

Add two entries to `protocol/fixtures/rpc-v1-samples.json` in the file's existing format:

```json
  {
    "name": "inventory.preview",
    "request": { "jsonrpc": "2.0", "id": 320, "method": "inventory.preview", "params": { "entryIds": ["skill:cursor:def", "skill:trae:abc"] } },
    "response": { "jsonrpc": "2.0", "id": 320, "result": {
      "token": "11111111-2222-3333-4444-555555555555",
      "revision": 3,
      "plan": {
        "groups": [
          { "groupId": "dup:dupe", "name": "dupe", "keptEntryId": "skill:claude-code:abc", "keptPath": "/Users/demo/.claude/skills/dupe" }
        ],
        "removals": [
          { "entryId": "skill:cursor:def", "groupId": "dup:dupe", "path": "/Users/demo/.cursor/skills/dupe", "kind": "duplicateCopy", "bytes": 4096 },
          { "entryId": "skill:trae:abc", "groupId": "dangling:skill:trae:abc", "path": "/Users/demo/.trae/skills/broken", "kind": "danglingMount", "bytes": 0 }
        ],
        "skipped": []
      },
      "totalBytes": 4096
    } }
  },
  {
    "name": "inventory.execute",
    "request": { "jsonrpc": "2.0", "id": 321, "method": "inventory.execute", "params": { "token": "11111111-2222-3333-4444-555555555555" } },
    "response": { "jsonrpc": "2.0", "id": 321, "result": {
      "result": {
        "trashedItems": [],
        "skippedProtectedItems": [],
        "failedItems": [],
        "trashedCount": 0,
        "freedBytes": 0,
        "completedAt": "2026-12-05T00:00:00Z"
      }
    } }
  }
```

- [ ] **Step 7: Run protocol tests**

Run: `cd apps/desktop && npx vitest run src/rpc/protocol.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add protocol/ apps/desktop/src/rpc/protocol.test.ts
git commit -m "feat(protocol): add inventory.preview and inventory.execute schemas and fixtures"
```

---

### Task 4: Sidecar handlers and `inventoryCleaner` lifecycle

**Files:**
- Modify: `Sources/AICleanerSidecar/RPCWire.swift` (next to `inventorySnapshot` at line ~369)
- Modify: `Sources/AICleanerSidecar/SidecarServer.swift` (state ~142–144, `isIdle` ~232, dispatch ~361–365, `listInventory` ~1277–1320)
- Test: `Tests/AICleanerSidecarTests/SidecarFlowTests.swift`

**Interfaces:**
- Consumes: Task 2 (`InventoryCleaner`, `PreparedInventoryCleanup`, `InventoryCleanupPlan`), Task 1 (`skillMountRootKeys`, `withSkillMountRoots`), `RPCError.invalidParams` (`-32602`), `RPCError.invalidConfirmation` (`-32006`), `RPCWire.cleanup`, `RPCWire.localizedMessage`.
- Produces:
  - `RPCWire.inventoryCleanupPlan(_ plan: InventoryCleanupPlan) -> RPCValue`
  - RPC `inventory.preview` `{ entryIds }` → `{ token, revision, plan, totalBytes }`; `invalidEntryIDs` → `RPCError.invalidParams`
  - RPC `inventory.execute` `{ token }` → `{ result, historyRecord? | historyError? }`; stale/double token or `premiseFailed` → `RPCError.invalidConfirmation`

- [ ] **Step 1: Write the failing sidecar tests**

Append inside `SidecarFlowTests` right after `testInventoryListAndResolvePath`:

```swift
    /// Two identical copies under the fixture home → one `duplicateCopies` group with one removable member.
    private func seedDuplicateCopies(_ fixture: Fixture) throws {
        let fm = FileManager.default
        for rel in [".claude/skills/dupe", ".cursor/skills/dupe"] {
            let dir = fixture.root.appendingPathComponent(rel, isDirectory: true)
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data("---\nname: dupe\ndescription: Dup\n---\n# Dup\n".utf8).write(to: dir.appendingPathComponent("SKILL.md"))
        }
    }

    func testInventoryPreviewRejectsBadIDs() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try seedDuplicateCopies(fixture)
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        let group = try XCTUnwrap(list["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") })
        let removable = try XCTUnwrap(group["removableEntityIds"]?.array?.compactMap(\.string).first)
        let kept = try XCTUnwrap(group["keptEntityId"]?.string)

        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string("nope")])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string(kept)])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string(removable), .string(removable)])])
        try await client.expectError(-32602, from: "inventory.preview", ["entryIds": .array([.string(removable)]), "extra": .bool(true)])
    }

    func testInventoryPreviewAndExecuteHappyPath() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try seedDuplicateCopies(fixture)
        #if !os(Windows)
        let fm = FileManager.default
        _ = try fm.createDirectory(at: fixture.root.appendingPathComponent(".agents/skills", isDirectory: true), withIntermediateDirectories: true)
        let trae = fixture.root.appendingPathComponent(".trae/skills", isDirectory: true)
        try fm.createDirectory(at: trae, withIntermediateDirectories: true)
        try fm.createSymbolicLink(atPath: trae.appendingPathComponent("broken").path, withDestinationPath: "../../.agents/skills/missing-skill")
        #endif
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        let group = try XCTUnwrap(list["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") })
        var ids = try XCTUnwrap(group["removableEntityIds"]?.array?.compactMap(\.string))
        XCTAssertEqual(ids.count, 1)
        #if !os(Windows)
        let broken = try XCTUnwrap(list["unlinkedMounts"]?.array?.first { $0["name"] == .string("broken") })
        XCTAssertEqual(broken["kind"], .string("dangling"))
        XCTAssertEqual(broken["removable"], .bool(true))
        ids.append(try XCTUnwrap(broken["entryId"]?.string))
        #endif

        let preview = try await client.call("inventory.preview", ["entryIds": .array(ids.map(RPCValue.string))])
        let token = try XCTUnwrap(preview["token"]?.string)
        XCTAssertEqual(preview["revision"], list["revision"])
        let plan = try XCTUnwrap(preview["plan"]?.object)
        XCTAssertEqual(plan["removals"]?.array?.count, ids.count)
        XCTAssertEqual(plan["groups"]?.array?.count, 1)
        XCTAssertEqual(plan["skipped"]?.array?.count, 0)
        XCTAssertEqual(preview["totalBytes"], .integer(4096))

        let executed = try await client.call("inventory.execute", ["token": .string(token)])
        let result = try XCTUnwrap(executed["result"]?.object)
        XCTAssertEqual(result["trashedItems"]?.array?.count, ids.count)
        XCTAssertEqual(result["freedBytes"], .integer(4096))
        XCTAssertNotNil(executed["historyRecord"])

        // Token is single-use.
        try await client.expectError(-32006, from: "inventory.execute", ["token": .string(token)])

        XCTAssertTrue(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".claude/skills/dupe/SKILL.md").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".cursor/skills/dupe").path))
        #if !os(Windows)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".trae/skills/broken").path))
        #endif
        let history = try await client.call("history.list")
        XCTAssertGreaterThan(history["records"]?.array?.count ?? 0, 0)
    }

    func testInventoryPreviewTokenInvalidatedByRelist() async throws {
        let fixture = try Fixture()
        defer { fixture.remove() }
        try seedDuplicateCopies(fixture)
        let client = fixture.client
        _ = try await client.call("core.handshake", ["protocolVersion": .string("1.0")])
        let list = try await client.call("inventory.list")
        let removable = try XCTUnwrap(
            list["groups"]?.array?.first { $0["kind"] == .string("duplicateCopies") }?["removableEntityIds"]?.array?.compactMap(\.string).first
        )
        let preview = try await client.call("inventory.preview", ["entryIds": .array([.string(removable)])])
        let token = try XCTUnwrap(preview["token"]?.string)

        _ = try await client.call("inventory.list") // bumps revision → stale token
        try await client.expectError(-32006, from: "inventory.execute", ["token": .string(token)])
        XCTAssertTrue(FileManager.default.fileExists(atPath: fixture.root.appendingPathComponent(".cursor/skills/dupe/SKILL.md").path),
                      "stale token must not move anything")
    }
```

Notes for the implementer:
- `expectError(-32006, …)` relies on `invalidConfirmation` being `-32006` (`RPCValue.swift:119`).
- The duplicate pair: both copies are outside `~/.agents/skills`, identical mtime, so `keepAgents → keepLatest → tie-break (shortest path → lexicographic)` decides. The happy-path test asserts "kept `.claude` copy survives". If the planner's actual tie-break makes `.cursor` the kept one, swap the two `fileExists` assertions accordingly (do not change the planner).
- `totalBytes == 4096` and `freedBytes == 4096` assume the seeded `SKILL.md` is 4096 bytes. Compute the real length of the seeded string once and use that constant in both assertions instead of hardcoding `4096` if the assertion fails.

- [ ] **Step 2: Run to verify failure**

Run: `swift build --product aicleaner-core && swift test --filter "SidecarFlowTests/testInventoryPreview"`
Expected: FAIL at runtime (`inventory.preview` returns method-not-found).

- [ ] **Step 3: Add `RPCWire.inventoryCleanupPlan`**

In `Sources/AICleanerSidecar/RPCWire.swift`, immediately after `inventorySnapshot`:

```swift
    static func inventoryCleanupPlan(_ plan: InventoryCleanupPlan) -> RPCValue {
        .object([
            "groups": .array(plan.groups.map { group in
                .object([
                    "groupId": .string(group.groupID),
                    "name": .string(group.name),
                    "keptEntryId": .string(group.keptEntryID),
                    "keptPath": .string(group.keptPath),
                ])
            }),
            "removals": .array(plan.removals.map { removal in
                .object([
                    "entryId": .string(removal.entryID),
                    "groupId": .string(removal.groupID),
                    "path": .string(removal.path),
                    "kind": .string(removal.kind.rawValue),
                    "bytes": .integer(removal.bytes),
                ])
            }),
            "skipped": .array(plan.skipped.map { skipped in
                .object([
                    "entryId": .string(skipped.entryID),
                    "path": .string(skipped.path),
                    "reason": .string(skipped.reason),
                    "reasonMessage": localizedMessage(skipped.reasonMessage),
                ])
            }),
        ])
    }
```

`localizedMessage(_:)` is the existing private helper in `RPCWire` (used at lines 35–44).

- [ ] **Step 4: Add state and lifecycle to `SidecarServer.swift`**

4a. Next to `inventorySnapshot` / `inventoryRevision` / `inventoryPathsByID` (lines ~142–144), add:

```swift
    private var inventoryCleaner: InventoryCleaner?
    private var inventoryPreview: InventoryPreview?

    private struct InventoryPreview {
        let token: String
        let prepared: PreparedInventoryCleanup
        let sources: [ResolvedInventorySource]
        let cleaner: InventoryCleaner
    }
```

4b. In `isIdle(now:)` (line ~232) append `&& inventoryPreview == nil` to the existing condition.

4c. In `listInventory()`:
- At the **top** of the function body add `inventoryPreview = nil`.
- Just before `return RPCWire.inventorySnapshot(snapshot)`, add:

```swift
        let inventoryGuard = scanner.safetyGuard.withSkillMountRoots(
            SafetyGuard.skillMountRootKeys(from: resolved.accepted, platform: platform)
        )
        inventoryCleaner = InventoryCleaner(
            platform: platform,
            safetyGuard: inventoryGuard,
            trashCleaner: TrashCleaner(platform: platform, safetyGuard: inventoryGuard)
        )
```

`scanner` is `private var scanner: any ScanPerforming` and the protocol exposes `var safetyGuard: SafetyGuard { get }`. Do **not** touch `self.cleaner` (the regular-scan cleaner) or the guard shared with `ClientPackLoader` / `CustomDirectoryStore` / `RepoRootStore`.

4d. In the dispatch `switch` after `case "inventory.resolvePath":`, add:

```swift
        case "inventory.preview":
            return try previewInventoryCleanup(params)
        case "inventory.execute":
            return try executeInventoryCleanup(params)
```

`"inventory"` is already in the method-prefix list at line ~278; no change there.

- [ ] **Step 5: Implement the handlers**

Add after `resolveInventoryPath`:

```swift
    private func previewInventoryCleanup(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["entryIds"] else { throw RPCError.invalidParams }
        guard case .array(let rawIDs) = params["entryIds"] else { throw RPCError.invalidParams }
        let entryIDs = rawIDs.compactMap { value -> String? in
            if case .string(let id) = value { return id } else { return nil }
        }
        guard entryIDs.count == rawIDs.count, (1...200).contains(entryIDs.count) else { throw RPCError.invalidParams }
        guard let snapshot = inventorySnapshot, let cleaner = inventoryCleaner else { throw RPCError.invalidParams }

        let resolved = InventorySourceCatalog.resolve(
            platform: platform,
            safetyGuard: scanner.safetyGuard,
            disabledBuiltInIDs: Set((try? settings.load().disabledBuiltInClientIds) ?? []),
            plugins: pluginSnapshots
        )
        let prepared: PreparedInventoryCleanup
        do {
            prepared = try cleaner.preview(entryIDs: entryIDs, snapshot: snapshot, sources: resolved.accepted)
        } catch InventoryCleanerError.invalidEntryIDs {
            throw RPCError.invalidParams
        }
        inventoryPreview = InventoryPreview(token: prepared.token, prepared: prepared, sources: resolved.accepted, cleaner: cleaner)
        return .object([
            "token": .string(prepared.token),
            "revision": .integer(prepared.revision),
            "plan": RPCWire.inventoryCleanupPlan(prepared.plan),
            "totalBytes": .integer(prepared.plan.totalBytes),
        ])
    }

    private func executeInventoryCleanup(_ params: [String: RPCValue]) throws -> RPCValue {
        guard Set(params.keys) == ["token"] else { throw RPCError.invalidParams }
        let token = try requiredString("token", in: params)
        guard let current = inventoryPreview, current.token == token,
              let snapshot = inventorySnapshot, snapshot.revision == current.prepared.revision else {
            throw RPCError.invalidConfirmation
        }
        inventoryPreview = nil // single-use: cleared on success AND failure

        let result: CleanupResult
        do {
            result = try current.cleaner.execute(current.prepared, snapshot: snapshot, sources: current.sources)
        } catch InventoryCleanerError.premiseFailed {
            throw RPCError.invalidConfirmation
        }
        var reply: [String: RPCValue] = ["result": RPCWire.cleanup(result)]
        do {
            if let record = try history.record(result: result) { reply["historyRecord"] = try .model(record) }
        } catch {
            // Cleanup already happened; surface the storage error without letting the client retry.
            reply["historyError"] = RPCError.storage(error).value
        }
        return .object(reply)
    }
```

- [ ] **Step 6: Run sidecar tests**

Run: `swift build --product aicleaner-core && swift test --filter "SidecarFlowTests/testInventoryPreview"`
Expected: PASS (3 tests).

- [ ] **Step 7: Commit**

```bash
git add Sources/AICleanerSidecar/ Tests/AICleanerSidecarTests/SidecarFlowTests.swift
git commit -m "feat(sidecar): add inventory.preview / inventory.execute with token-bound cleanup"
```

---

### Task 5: Rust host whitelist and timeout tier

**Files:**
- Modify: `apps/desktop/src-tauri/src/sidecar.rs` (`ALLOWED_METHODS` ~line 59, timeout ~line 476, test ~line 572)

- [ ] **Step 1: Update the test first**

In `sidecar.rs`, change `assert_eq!(ALLOWED_METHODS.len(), 45);` to `assert_eq!(ALLOWED_METHODS.len(), 47);` and, next to the existing `inventory.*` assertions, add:

```rust
        assert!(is_allowed_method("inventory.preview"));
        assert!(is_allowed_method("inventory.execute"));
```

- [ ] **Step 2: Run to verify failure**

Run: `cd apps/desktop/src-tauri && cargo +1.91.1 test --lib sidecar`
Expected: FAIL (`assert_eq!(left: 45, right: 47)`).

- [ ] **Step 3: Add the methods and the timeout tier**

After `"inventory.resolvePath",` add:

```rust
    "inventory.preview",
    "inventory.execute",
```

Change the timeout condition to:

```rust
        let timeout = if method == "trash.execute" || method == "uninstall.execute" || method == "inventory.execute" {
```

- [ ] **Step 4: Run Rust tests**

Run: `cd apps/desktop/src-tauri && cargo +1.91.1 test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src-tauri/src/sidecar.rs
git commit -m "feat(host): whitelist inventory.preview / inventory.execute and give execute the 180s timeout"
```

---

### Task 6: Frontend DTOs, client methods, and i18n copy

**Files:**
- Modify: `apps/desktop/src/rpc/types.ts`, `apps/desktop/src/rpc/client.ts`
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`, `apps/desktop/src/i18n/messages/en.ts`

**Interfaces:**
- Produces:
  - `PlannedRemovalKindDTO`, `PlannedRemovalDTO`, `PlanGroupDTO`, `SkippedRemovalDTO`, `InventoryCleanupPlanDTO`, `InventoryPreviewResponse`, `InventoryExecuteResponse`
  - `CoreClient.previewInventoryCleanup(entryIds: string[]): Promise<InventoryPreviewResponse>`
  - `CoreClient.executeInventoryCleanup(token: string): Promise<InventoryExecuteResponse>`
  - i18n keys listed in Step 3

- [ ] **Step 1: Add DTOs**

In `apps/desktop/src/rpc/types.ts`, next to `InventoryListResponse`:

```typescript
export type PlannedRemovalKindDTO = 'duplicateCopy' | 'danglingMount';

export interface PlannedRemovalDTO {
  entryId: string;
  groupId: string;
  path: string;
  kind: PlannedRemovalKindDTO;
  bytes: number;
}

export interface PlanGroupDTO {
  groupId: string;
  name: string;
  keptEntryId: string;
  keptPath: string;
}

export interface SkippedRemovalDTO {
  entryId: string;
  path: string;
  reason: string;
  reasonMessage: LocalizedMessageDTO;
}

export interface InventoryCleanupPlanDTO {
  groups: PlanGroupDTO[];
  removals: PlannedRemovalDTO[];
  skipped: SkippedRemovalDTO[];
}

export interface InventoryPreviewResponse {
  token: string;
  revision: number;
  plan: InventoryCleanupPlanDTO;
  totalBytes: number;
}

export interface InventoryExecuteResponse {
  result: CleanupResultDTO;
  historyRecord?: CleanupHistoryRecordDTO;
  historyError?: unknown;
}
```

Confirm `CleanupHistoryRecordDTO` exists in `types.ts` (grep `CleanupHistoryRecordDTO`); if the existing `trash.execute` response types `historyRecord` differently, use that same type.

- [ ] **Step 2: Add client methods**

In `apps/desktop/src/rpc/client.ts` inside `export class CoreClient`, after `listInventory()`:

```typescript
  previewInventoryCleanup(entryIds: string[]): Promise<InventoryPreviewResponse> {
    return this.transport.request<InventoryPreviewResponse>('inventory.preview', { entryIds });
  }

  executeInventoryCleanup(token: string): Promise<InventoryExecuteResponse> {
    return this.transport.request<InventoryExecuteResponse>('inventory.execute', { token });
  }
```

Add both type imports to the existing `import type { ... } from './types'` list.

- [ ] **Step 3: Add i18n copy**

In `zh-CN.ts`, add inside the existing `inventory.*` block (next to `'inventory.detail.removableLabel'`):

```typescript
  'inventory.cleanup.displayName': '{name}',
  'inventory.cleanup.action': '清理已勾选的 {count} 项（预计释放 {bytes}）',
  'inventory.cleanup.selectNone': '取消全选',
  'inventory.cleanup.selectAll': '全选可移除项',
  'inventory.cleanup.skippedTitle': '以下 {count} 项将被安全策略拦截，不会移除',
  'inventory.cleanup.staleHint': '盘点结果已变化，请刷新后重试',
  'inventory.cleanup.dependencyHint': '未纳入盘点的项目级符号链接无法自动检测，移除前请确认没有项目依赖这些副本。',
  'inventory.cleanup.confirmTitle': '确认移入废纸篓',
  'inventory.cleanup.confirmAction': '移入废纸篓',
  'inventory.cleanup.cancel': '取消',
  'inventory.cleanup.softProtected': '被安全策略拦截：{reason}',
  'inventory.cleanup.softProtectedChild': '{name} 被安全策略拦截：{reason}',
  'inventory.cleanup.staleRevision': '盘点结果已更新，请重新预览',
  'inventory.cleanup.keptVanished': '保留项已不存在，请重新盘点',
  'inventory.cleanup.keptChanged': '保留项内容已变化，请重新盘点',
  'inventory.cleanup.dependentAppeared': '候选副本已被其他挂载依赖，请重新盘点',
  'inventory.cleanup.kindChanged': '条目类型已变化，请重新盘点',
  'inventory.cleanup.linkTargetChanged': '悬空链接目标已变化，请重新盘点',
  'inventory.cleanup.outsideRoot': '条目已不在 skills 根内，请重新盘点',
  'safety.skillMount.outsideRoot': '符号链接不在已校验的 skills 根内',
  'safety.skillMount.notDangling': '符号链接目标仍然存在，不是悬空链接',
```

In `en.ts`, add the same keys:

```typescript
  'inventory.cleanup.displayName': '{name}',
  'inventory.cleanup.action': 'Clean up {count} selected items (est. {bytes})',
  'inventory.cleanup.selectNone': 'Deselect all',
  'inventory.cleanup.selectAll': 'Select all removable',
  'inventory.cleanup.skippedTitle': '{count} items will be blocked by safety policy and will not be removed',
  'inventory.cleanup.staleHint': 'The inventory has changed. Refresh and try again.',
  'inventory.cleanup.dependencyHint': 'Project-level symlinks outside this inventory cannot be detected automatically. Make sure no project depends on these copies before removing them.',
  'inventory.cleanup.confirmTitle': 'Move to Trash',
  'inventory.cleanup.confirmAction': 'Move to Trash',
  'inventory.cleanup.cancel': 'Cancel',
  'inventory.cleanup.softProtected': 'Blocked by safety policy: {reason}',
  'inventory.cleanup.softProtectedChild': '{name} is blocked by safety policy: {reason}',
  'inventory.cleanup.staleRevision': 'The inventory has been refreshed; preview again',
  'inventory.cleanup.keptVanished': 'The kept copy no longer exists; refresh the inventory',
  'inventory.cleanup.keptChanged': 'The kept copy has changed; refresh the inventory',
  'inventory.cleanup.dependentAppeared': 'A mount now depends on this copy; refresh the inventory',
  'inventory.cleanup.kindChanged': 'Item type has changed; refresh the inventory',
  'inventory.cleanup.linkTargetChanged': 'The dangling link target has changed; refresh the inventory',
  'inventory.cleanup.outsideRoot': 'Item is no longer inside a skills root; refresh the inventory',
  'safety.skillMount.outsideRoot': 'Symlink is not inside a verified skills root',
  'safety.skillMount.notDangling': 'Symlink target still exists; not a dangling link',
```

The backend emits the `inventory.cleanup.*` and `safety.skillMount.*` keys as `LocalizedMessage`s; `en.ts` is what `translator.resolveLocalizedMessage` resolves them against, while `zh-CN` falls back to the raw Chinese `reason` string the backend also sends.

- [ ] **Step 4: Run typecheck and i18n tests**

Run: `cd apps/desktop && npm run typecheck && npx vitest run src/i18n/ src/rpc/`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/desktop/src/rpc/ apps/desktop/src/i18n/
git commit -m "feat(desktop): add inventory cleanup RPC client and bilingual i18n keys"
```

---

### Task 7: `InventoryView` cleanup action bar, selection, and confirmation modal

**Files:**
- Modify: `apps/desktop/src/views/InventoryView.tsx`, `InventoryView.css`
- Modify: `apps/desktop/src/views/InventoryView.test.tsx`, `apps/desktop/src/i18n/bilingualViews.test.tsx`
- Modify: `apps/desktop/src/App.tsx` (inventory wiring at ~lines 290–293, 478–500, 1902–1910)

**Interfaces:**
- Consumes: Task 6 types/client.
- Produces: `InventoryViewProps` gains `onPreviewCleanup: (entryIds: string[]) => Promise<InventoryPreviewResponse | null>` and `onExecuteCleanup: (token: string) => Promise<InventoryExecuteResponse | null>`. New test ids: `inventory-cleanup-bar`, `inventory-select-all`, `inventory-cleanup-submit`, `inventory-check-<entryId>`, `inventory-cleanup-modal`, `inventory-cleanup-skipped-title`, `inventory-cleanup-confirm`, `inventory-cleanup-cancel`.

- [ ] **Step 1: Write the failing view tests**

Add `onPreviewCleanup: vi.fn()` and `onExecuteCleanup: vi.fn()` to the default props in `renderView` (`InventoryView.test.tsx:214`) so existing tests keep compiling. Then append inside `describe('InventoryView', …)`:

```typescript
  function dataWithRemovableDuplicate(): InventoryListResponse {
    const data = makeInventoryData();
    data.groups.push({
      groupId: 'dup:cleanup',
      name: 'cleanup-dupe',
      kind: 'duplicateCopies',
      entityIds: ['ent-rem-a', 'ent-rem-b'],
      keptEntityId: 'ent-rem-a',
      removableEntityIds: ['ent-rem-b'],
      switchedForDependents: false,
      reclaimableBytes: 1024,
    });
    data.skillEntities.push(
      makeEntity({ entryId: 'ent-rem-a', name: 'cleanup-dupe', path: '/Users/demo/.claude/skills/cleanup-dupe', removable: false, mounts: [] }),
      makeEntity({ entryId: 'ent-rem-b', name: 'cleanup-dupe', path: '/Users/demo/.cursor/skills/cleanup-dupe', removable: true, mounts: [], reclaimableBytes: 1024 }),
    );
    return data;
  }

  it('shows the cleanup bar only when removable items exist and submits the checked IDs', async () => {
    const onPreviewCleanup = vi.fn().mockResolvedValue(null);
    renderView({ data: dataWithRemovableDuplicate(), onPreviewCleanup });

    expect(screen.getByTestId('inventory-cleanup-bar')).toBeTruthy();
    const submit = screen.getByTestId('inventory-cleanup-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => expect(onPreviewCleanup).toHaveBeenCalledWith(['ent-rem-b']));
  });

  it('hides the cleanup bar when nothing is removable', () => {
    renderView();
    expect(screen.queryByTestId('inventory-cleanup-bar')).toBeNull();
  });

  it('lists removal paths and skipped items in the confirmation modal, then executes with the token', async () => {
    const data = dataWithRemovableDuplicate();
    const onPreviewCleanup = vi.fn().mockResolvedValue({
      token: 'tok-1',
      revision: data.revision,
      plan: {
        groups: [{ groupId: 'dup:cleanup', name: 'cleanup-dupe', keptEntryId: 'ent-rem-a', keptPath: '/Users/demo/.claude/skills/cleanup-dupe' }],
        removals: [{ entryId: 'ent-rem-b', groupId: 'dup:cleanup', path: '/Users/demo/.cursor/skills/cleanup-dupe', kind: 'duplicateCopy', bytes: 1024 }],
        skipped: [{ entryId: 'ent-x', path: '/Users/demo/.trae/skills/x', reason: 'memory.md: soft', reasonMessage: { key: 'inventory.cleanup.softProtectedChild', params: { name: 'memory.md', reason: 'soft' } } }],
      },
      totalBytes: 1024,
    });
    const onExecuteCleanup = vi.fn().mockResolvedValue({ result: { trashedItems: [], skippedProtectedItems: [], failedItems: [], trashedCount: 1, freedBytes: 1024, completedAt: '' } });
    const onRefresh = vi.fn();
    renderView({ data, onPreviewCleanup, onExecuteCleanup, onRefresh });

    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    fireEvent.click(screen.getByTestId('inventory-cleanup-submit'));
    const modal = await screen.findByTestId('inventory-cleanup-modal');
    expect(modal).toHaveTextContent('/Users/demo/.cursor/skills/cleanup-dupe');
    expect(screen.getByTestId('inventory-cleanup-skipped-title')).toHaveTextContent('1');
    expect(modal).toHaveTextContent('/Users/demo/.trae/skills/x');

    fireEvent.click(screen.getByTestId('inventory-cleanup-confirm'));
    await waitFor(() => expect(onExecuteCleanup).toHaveBeenCalledWith('tok-1'));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(screen.queryByTestId('inventory-cleanup-modal')).toBeNull();
  });

  it('shows the stale hint when preview fails and keeps the item checked', async () => {
    const onPreviewCleanup = vi.fn().mockResolvedValue(null);
    renderView({ data: dataWithRemovableDuplicate(), onPreviewCleanup });
    fireEvent.click(screen.getByTestId('inventory-check-ent-rem-b'));
    fireEvent.click(screen.getByTestId('inventory-cleanup-submit'));
    await screen.findByText('盘点结果已变化，请刷新后重试');
    expect((screen.getByTestId('inventory-check-ent-rem-b') as HTMLInputElement).checked).toBe(true);
  });
```

The `SkillDedupeGroupDTO` / `SkillEntityDTO` literal fields above (`entityIds`, `switchedForDependents`, `reclaimableBytes`, `mounts`) must match the real DTO names — check `types.ts` and `makeEntity` defaults first; if `makeInventoryData()` returns a shared object across tests, build a fresh copy via spread instead of `push`ing into it.

- [ ] **Step 2: Run to verify failure**

Run: `cd apps/desktop && npx vitest run src/views/InventoryView.test.tsx`
Expected: FAIL (`inventory-cleanup-bar` not found).

- [ ] **Step 3: Implement the action bar and modal**

3a. Extend `InventoryViewProps`:

```typescript
  onPreviewCleanup: (entryIds: string[]) => Promise<InventoryPreviewResponse | null>;
  onExecuteCleanup: (token: string) => Promise<InventoryExecuteResponse | null>;
```

3b. Add state inside `InventoryView`:

```typescript
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [cleanupPreview, setCleanupPreview] = useState<InventoryPreviewResponse | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupStale, setCleanupStale] = useState(false);

  const removableIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of groups) for (const id of group.removableEntityIds) ids.add(id);
    for (const mount of unlinkedMounts) if (mount.kind === 'dangling' && mount.removable) ids.add(mount.entryId);
    return ids;
  }, [groups, unlinkedMounts]);
  const removableBytesById = useMemo(() => {
    const map = new Map<string, number>();
    for (const entity of entities) map.set(entity.entryId, entity.reclaimableBytes);
    return map;
  }, [entities]);
  const checkedBytes = useMemo(
    () => Array.from(checkedIds).reduce((sum, id) => sum + (removableBytesById.get(id) ?? 0), 0),
    [checkedIds, removableBytesById],
  );

  useEffect(() => {
    setCheckedIds(new Set());
    setCleanupPreview(null);
    setCleanupStale(false);
  }, [data?.revision]);

  const toggleChecked = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const toggleSelectAll = () => setCheckedIds(checkedIds.size === removableIds.size ? new Set() : new Set(removableIds));

  const handleSubmitCleanup = async () => {
    setCleanupBusy(true);
    setCleanupStale(false);
    try {
      const res = await onPreviewCleanup(Array.from(checkedIds).sort());
      if (res) setCleanupPreview(res); else setCleanupStale(true);
    } catch {
      setCleanupStale(true);
    } finally {
      setCleanupBusy(false);
    }
  };

  const handleConfirmCleanup = async () => {
    if (!cleanupPreview) return;
    setCleanupBusy(true);
    try {
      const res = await onExecuteCleanup(cleanupPreview.token);
      setCleanupPreview(null);
      if (res) onRefresh(); else setCleanupStale(true);
    } catch {
      setCleanupPreview(null);
      setCleanupStale(true);
    } finally {
      setCleanupBusy(false);
    }
  };
```

(`groups`, `unlinkedMounts`, `entities` are the existing derived arrays in the component — confirm their names with `grep -n "const groups\|const unlinkedMounts\|const entities" InventoryView.tsx`.)

3c. In the detail panel where `isRemovable` is computed (around line 525), render a checkbox before the row's name:

```tsx
{isRemovable && (
  <input
    type="checkbox"
    data-testid={`inventory-check-${member.entryId}`}
    checked={checkedIds.has(member.entryId)}
    onChange={() => toggleChecked(member.entryId)}
  />
)}
```

Render the same checkbox on top-level `dangling` unlinked-mount rows (around line 318) so users can select them without opening the detail panel, and also on top-level entity rows whose `entity.removable` is true (around line 406).

3d. Footer:

```tsx
{removableIds.size > 0 && (
  <footer className="inventory-cleanup-bar" data-testid="inventory-cleanup-bar">
    <button type="button" className="inventory-cleanup-select" data-testid="inventory-select-all" onClick={toggleSelectAll}>
      {checkedIds.size === removableIds.size ? t('inventory.cleanup.selectNone') : t('inventory.cleanup.selectAll')}
    </button>
    {cleanupStale && <span className="inventory-cleanup-stale">{t('inventory.cleanup.staleHint')}</span>}
    <button
      type="button"
      className="inventory-cleanup-submit"
      data-testid="inventory-cleanup-submit"
      disabled={checkedIds.size === 0 || cleanupBusy}
      onClick={() => void handleSubmitCleanup()}
    >
      {t('inventory.cleanup.action', { count: checkedIds.size, bytes: formatBytes(checkedBytes) })}
    </button>
  </footer>
)}
```

3e. Modal — a small inline component in the same file:

```tsx
{cleanupPreview && (
  <InventoryCleanupModal
    preview={cleanupPreview}
    busy={cleanupBusy}
    onCancel={() => setCleanupPreview(null)}
    onConfirm={() => void handleConfirmCleanup()}
  />
)}

function InventoryCleanupModal({ preview, busy, onCancel, onConfirm }: {
  preview: InventoryPreviewResponse;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t, translator } = useI18n();
  return (
    <div className="inventory-cleanup-overlay" role="dialog" aria-modal="true" data-testid="inventory-cleanup-modal">
      <div className="inventory-cleanup-dialog">
        <h3>{t('inventory.cleanup.confirmTitle')}</h3>
        <p className="inventory-cleanup-hint">{t('inventory.cleanup.dependencyHint')}</p>
        <ul className="inventory-cleanup-paths">
          {preview.plan.removals.map((r) => (
            <li key={r.entryId}><span className="mono">{r.path}</span><span className="mono-num">{formatBytes(r.bytes)}</span></li>
          ))}
        </ul>
        {preview.plan.skipped.length > 0 && (
          <>
            <h4 data-testid="inventory-cleanup-skipped-title">{t('inventory.cleanup.skippedTitle', { count: preview.plan.skipped.length })}</h4>
            <ul className="inventory-cleanup-skipped">
              {preview.plan.skipped.map((s) => (
                <li key={s.entryId}><span className="mono">{s.path}</span><span>{translator.resolveLocalizedMessage(s.reasonMessage, s.reason)}</span></li>
              ))}
            </ul>
          </>
        )}
        <div className="inventory-cleanup-actions">
          <button type="button" data-testid="inventory-cleanup-cancel" onClick={onCancel} disabled={busy}>{t('inventory.cleanup.cancel')}</button>
          <button type="button" data-testid="inventory-cleanup-confirm" onClick={onConfirm} disabled={busy}>{t('inventory.cleanup.confirmAction')}</button>
        </div>
      </div>
    </div>
  );
}
```

3f. CSS — add to `InventoryView.css`. Use only tokens already present in that file (grep `var(--` to see which are in use; reuse them):

```css
.inventory-cleanup-bar {
  position: sticky;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-top: 1px solid var(--border-subtle);
  background: var(--surface-elevated);
}

.inventory-cleanup-submit {
  margin-left: auto;
}

.inventory-cleanup-overlay {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--text-primary) 20%, transparent);
  opacity: 0;
  animation: inventory-cleanup-fade-in 160ms ease-out forwards;
}

.inventory-cleanup-dialog {
  max-width: 640px;
  width: calc(100% - 48px);
  max-height: calc(100vh - 96px);
  overflow: auto;
  padding: 20px 24px;
  border-radius: 12px;
  background: var(--surface-elevated);
  border: 1px solid var(--border-subtle);
  transform: translateY(8px);
  animation: inventory-cleanup-rise 160ms ease-out forwards;
}

@keyframes inventory-cleanup-fade-in { to { opacity: 1; } }
@keyframes inventory-cleanup-rise { to { transform: translateY(0); } }

@media (prefers-reduced-motion: reduce) {
  .inventory-cleanup-overlay, .inventory-cleanup-dialog { animation: none; opacity: 1; transform: none; }
}
```

Replace `--border-subtle` / `--surface-elevated` / `--text-primary` with the exact token names `InventoryView.css` already uses if they differ. The `no-raw-colors` test will fail if a token name is wrong or a literal sneaks in.

- [ ] **Step 4: Wire `App.tsx`**

At the `<InventoryView … />` JSX (~line 1902) add:

```tsx
            onPreviewCleanup={async (entryIds) => {
              try {
                return await core.previewInventoryCleanup(entryIds);
              } catch {
                return null;
              }
            }}
            onExecuteCleanup={async (token) => {
              try {
                return await core.executeInventoryCleanup(token);
              } catch {
                return null;
              }
            }}
```

- [ ] **Step 5: Extend `bilingualViews.test.tsx`**

Find the existing `InventoryView` entry in `apps/desktop/src/i18n/bilingualViews.test.tsx`. Add a second render with mock data containing one `duplicateCopies` group and one checked item so the action bar and the modal appear, and keep the existing zero-CJK assertion over the whole rendered output. Reuse the `dataWithRemovableDuplicate` shape from Step 1.

- [ ] **Step 6: Run the frontend suite**

Run: `cd apps/desktop && npm run typecheck && npm test && npm run build`
Expected: PASS (including `no-raw-colors.test.ts`, `layout.test.ts`, `bilingualViews.test.tsx`).

- [ ] **Step 7: Commit**

```bash
git add apps/desktop/src/
git commit -m "feat(ui): add inventory cleanup action bar, selection, and confirmation modal"
```

---

### Task 8: E2E bridge + Playwright flow, AGENTS.md note, full verification, PR

**Files:**
- Modify: `apps/desktop/e2e/sidecar-bridge.mjs` (whitelist ~line 52; `seedSandbox`)
- Modify: `apps/desktop/e2e/desktop.e2e.spec.ts`
- Modify: `AGENTS.md` §3

- [ ] **Step 1: Extend the bridge whitelist and seed a removable copy**

In `sidecar-bridge.mjs`, after `'inventory.resolvePath',` add:

```javascript
  'inventory.preview',
  'inventory.execute',
```

In `seedSandbox` (grep `demo-skill`), add a second identical copy at `.cursor/skills/demo-skill/SKILL.md` (same bytes as the `.claude/skills/demo-skill` one) so the inventory contains one `duplicateCopies` group with a removable member. Confirm the bridge's sandbox home is what the sidecar sees as `homeDirectory` (it already is for the existing inventory E2E test).

- [ ] **Step 2: Add the E2E test**

Append to `desktop.e2e.spec.ts`:

```typescript
test('inventory cleanup: select, preview, confirm, and trash a duplicate copy', async ({ page }) => {
  await page.getByTestId('nav-inventory').click();
  await expect(page.getByTestId('inventory-cleanup-bar')).toBeVisible();
  await page.getByTestId('inventory-select-all').click();
  const submit = page.getByTestId('inventory-cleanup-submit');
  await expect(submit).toBeEnabled();
  await submit.click();
  const modal = page.getByTestId('inventory-cleanup-modal');
  await expect(modal).toBeVisible();
  await expect(modal).toContainText('demo-skill');
  await page.getByTestId('inventory-cleanup-confirm').click();
  await expect(page.getByTestId('inventory-cleanup-modal')).toHaveCount(0);
  await expect(page.getByText('demo-skill').first()).toBeVisible(); // kept copy still listed
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1020);
});
```

- [ ] **Step 3: Update `AGENTS.md` §3**

Under **Defense-in-depth `SafetyGuard`**, add this bullet (keep the list style consistent with its neighbours):

```markdown
   - `.skillMount` is reserved for the Skills & MCP inventory cleaner. It only allows a **dangling** symlink that is a direct child of a `skillsRoot` the `InventorySourceCatalog` accepted in the current snapshot; the root set lives on `SafetyGuard` (`skillMountRoots`) and is injected by `SidecarServer`. Never accept roots as a `validateTarget` parameter, never relax Windows reparse-point protection, and never use `.skillMount` for real directories.
```

- [ ] **Step 4: Full verification**

```bash
python3 scripts/generate-built-in-rules.py --check
swift test
swift build --product aicleaner-core
cd apps/desktop && npm run typecheck && npm test && npm run build
cd src-tauri && cargo +1.91.1 test
cd .. && npm run test:e2e
```
Expected: all PASS.

- [ ] **Step 5: Commit, push, open PR against `dev`**

```bash
git add apps/desktop/e2e/ AGENTS.md
git commit -m "test(e2e): cover the inventory cleanup flow and document .skillMount in AGENTS.md"
git push -u origin feat/skills-mcp-inventory-m1.5
gh pr create --base dev --title "feat(inventory): add Skills dedupe cleanup (M1.5)" --body "Implements M1.5 per docs/superpowers/specs/2026-12-04-skills-mcp-inventory-design.md §5 (v6, review decisions §12 items 10–13)."
```
