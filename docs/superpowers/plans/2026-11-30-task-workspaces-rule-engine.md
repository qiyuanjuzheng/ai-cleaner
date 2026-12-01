# Task Workspaces & Safe Git Worktree Rule Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade AI Cleaner's rule engine to safely discover, inspect, and clean ephemeral AI agent task workspaces and Git worktrees (Multica `~/multica_workspaces*`, Codex `~/.codex/worktrees`, Cursor `~/.cursor/worktrees`) using bounded prefix-root matching, marker-validated `taskWorkspaces` traversal, an `ephemeralWorkspace` safety profile, OS-level `flock` active-lock detection, and Trash-first cleanup followed by `git worktree prune`.

**Architecture:** Extend `protocol/rules-v1.schema.json`, `scripts/generate-built-in-rules.py`, and `ScanRule` with bounded single-segment prefix wildcards (`prefix*`), a new `taskWorkspaces` scan mode, and a `RuleSafetyProfile` (`.standard` vs `.ephemeralWorkspace`). Add a focused `GitWorktreeService` (pure-Swift `.git` pointer parsing + read-only `GIT_OPTIONAL_LOCKS=0 git status --porcelain` + post-trash `git --git-dir <common> worktree prune` via `ProcessLaunching` with fixed `argv` and no shell). Keep `.standard` `SafetyGuard` semantics unchanged for all existing rules and custom directories, enforce marker + `reviewSuggested` + active-lock + Trash-only invariants for `taskWorkspaces`, and keep `protocolVersion: "1.0"` backward compatible.

**Tech Stack:** Swift 6 (`AICleanerCore`), Python 3 + `jsonschema==4.23.0` (rule validation & codegen), TypeScript / Vitest (`apps/desktop/src/i18n/`).

## Global Constraints

- **Trash-only, never permanent delete**: All cleanup targets MUST move to OS Trash / Recycle Bin via `TrashCleaner` / `PlatformAdapter.moveToTrash`. Never invoke `git worktree remove` or `rm -rf`.
- **Zero regressions to `.standard` `SafetyGuard`**: Existing rules, custom directories, `/tmp` `TempDirectoryScanner` `.task_lock` behavior, and all credential/database/symlink/reparse protections remain strictly intact.
- **No shell interpolation**: All `git` invocations go through `ProcessLaunching` with fixed `argv` arrays, trusted executable search paths, bounded output, and strict timeouts; scan-time `git status` MUST pass `GIT_OPTIONAL_LOCKS=0` so scanning remains strictly read-only.
- **Data-driven rules & codegen**: Never hand-edit `EmbeddedBuiltInRules.swift`, `client-branding.generated.ts`, or `rules.en.generated.ts`; always regenerate and verify with `python3 scripts/generate-built-in-rules.py --check`.
- **Bilingual i18n parity**: Every new `LocalizedMessage` key emitted by Swift Core must exist in both `apps/desktop/src/i18n/messages/zh-CN.ts` and `apps/desktop/src/i18n/messages/en.ts`, and every new built-in rule ID must have English copy in `rules/i18n/en.json`.
- **Protocol v1 compatibility**: Do not break JSON-RPC `protocolVersion: "1.0"` wire contracts; all new UI messages ride on existing `LocalizedMessage` fields.

---

## File Map

- Modify: `protocol/rules-v1.schema.json` — add `taskWorkspaces` mode, `safetyProfile`, `workspaceMaxDepth`, `excludeDirNames`, `skipHiddenDirs`, `anyMarkers`, `lockFiles`, `worktreeSubpath` fields and validation rules.
- Modify: `scripts/generate-built-in-rules.py` — allow bounded single-segment prefix wildcard (`foo*`, prefix len >= 3, not hidden) and enforce `ephemeralWorkspace` compile-time invariants (`mode == "taskWorkspaces"`, non-empty `anyMarkers`, `recommendation == "reviewSuggested"`).
- Modify: `Sources/AICleanerCore/Models/ScanRule.swift` — add `ScanTargetMode.taskWorkspaces`, `RuleSafetyProfile`, workspace rule fields, static representative `resolveURL(homeDirectory:)`, and runtime `resolveURLs(homeDirectory:platform:)`.
- Modify: `Sources/AICleanerCore/Rules/BuiltInRuleCatalog.swift` — decode new optional `ScanRule` fields from embedded rule JSON.
- Create: `Sources/AICleanerCore/Services/GitWorktreeService.swift` — read-only linked worktree parser (`gitdir:` + `commondir` + `locked`), `GIT_OPTIONAL_LOCKS=0` dirty status check, and post-trash `git --git-dir <common> worktree prune`.
- Modify: `Sources/AICleanerCore/Rules/SafetyGuard.swift` — add `safetyProfile: RuleSafetyProfile = .standard` parameter to target/descendant/recursive validation, keeping `.standard` identical while allowing code-repo & symlink-entry cleanup inside validated `.ephemeralWorkspace` sandboxes; add `.codex/worktrees` and `.cursor/worktrees` to `blockedExactUserRoots`.
- Modify: `Sources/AICleanerCore/Services/DirectorySizer.swift` — thread `safetyProfile: RuleSafetyProfile = .standard` into `inspect(...)` and `safetyGuard.validateDescendant(...)`.
- Modify: `Sources/AICleanerCore/Models/CleanableItem.swift` — add `safetyProfile`, `activeLockFileNames`, `worktreeSubpath` (with safe defaults) so `TrashCleaner` applies identical safety profile, active-lock re-check, and post-trash worktree prune.
- Modify: `Sources/AICleanerCore/Services/SessionMetadataReader.swift` — add `taskWorkspaceMetadata(...)` to parse `.gc_meta.json`, `.task_owner`, workspace slug, and worktree repo name into friendly titles and project names.
- Modify: `Sources/AICleanerCore/Services/ScanEngine.swift` — iterate `rule.resolveURLs(homeDirectory:platform:)`, implement `case .taskWorkspaces` (bounded depth traversal, exclusions, marker check, OS `flock` active-lock skip, `GitWorktreeService` inspect, `ephemeralWorkspace` sizing, diagnostic logging on protected skips).
- Modify: `Sources/AICleanerCore/Services/TrashCleaner.swift` — thread `item.safetyProfile`, re-verify `activeLockFileNames` via `platform.hasActiveFileLock(at:)`, re-verify Git worktree lock before trashing, capture worktree info before trashing, and call `gitWorktreeService.pruneWorktree(info:)` after successful trash.
- Modify: `rules/macos.json`, `rules/windows.json`, `rules/linux.json`, `rules/i18n/en.json` — add Multica `multica-task-workspaces`, `multica-skill-cache`, `multica-protected-repos`; upgrade Codex `codex-worktrees`; add Cursor `cursor-worktrees`; run `python3 scripts/generate-built-in-rules.py`.
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`, `apps/desktop/src/i18n/messages/en.ts` — add localized templates for `core.workspace.*`, `safety.workspace.*`, `safety.worktree.*`.
- Create: `Tests/AICleanerCoreTests/GitWorktreeServiceTests.swift` — unit tests for `.git` pointer parsing, `locked` detection, dirty status check with `GIT_OPTIONAL_LOCKS=0`, and post-trash `worktree prune`.
- Create: `Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift` — end-to-end Swift tests covering dynamic prefix roots (`multica_workspaces_desktop-api.multica.ai`), marker filtering, `.repos`/`.task_roots` exclusion, `ephemeralWorkspace` allowing repo files & external auth symlinks while still blocking `.ssh`/special nodes, active `flock` skip, locked worktree block, uncommitted warning + `requiresIndividualSelection`, and real Trash + `git worktree prune`.
- Modify: `Tests/AICleanerCoreTests/BuiltInRulesAndEndToEndTests.swift`, `Tests/AICleanerCoreTests/PortableRulePackTests.swift` — add `.taskWorkspaces` case to mode switch in rule integrity checks.

---

### Task 1: Rule Schema, Codegen & `ScanRule` Dynamic Prefix Roots

**Files:**
- Modify: `protocol/rules-v1.schema.json:96-144`
- Modify: `scripts/generate-built-in-rules.py:109-152`
- Modify: `Sources/AICleanerCore/Models/ScanRule.swift:1-80`
- Modify: `Sources/AICleanerCore/Rules/BuiltInRuleCatalog.swift:38-114`
- Test: `Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift` (initial `ScanRule` resolution tests)

**Interfaces:**
- Produces:
  - `ScanTargetMode.taskWorkspaces`
  - `public enum RuleSafetyProfile: String, Codable, Hashable, Sendable { case standard, ephemeralWorkspace }`
  - `ScanRule` properties: `safetyProfile: RuleSafetyProfile`, `workspaceMaxDepth: Int`, `excludeDirNames: [String]`, `skipHiddenDirs: Bool`, `anyMarkers: [String]`, `lockFiles: [String]`, `worktreeSubpath: String?`
  - `ScanRule.resolveURLs(homeDirectory: URL, platform: any PlatformAdapter) -> [URL]`
  - `ScanRule.resolveURL(homeDirectory: URL) -> URL` (strips trailing `*` for static representative validation)

- [ ] **Step 1: Write the failing unit tests for `ScanRule.resolveURLs` dynamic prefix matching**

Create `Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift`:

```swift
import AICleanerCore
import Foundation
import XCTest

final class TaskWorkspaceScanAndTrashTests: XCTestCase {
    private var sandbox: TestSandbox!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "TaskWorkspaceTests")
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
    }

    func testScanRuleResolvesDynamicPrefixRootsAndSubpathsWithoutFollowingSymlinks() throws {
        let defaultRoot = try sandbox.createDirectory("multica_workspaces")
        let hostedRoot = try sandbox.createDirectory("multica_workspaces_desktop-api.multica.ai")
        _ = try sandbox.createDirectory("multica_workspaces_desktop-api.multica.ai/.skill-cache")
        _ = try sandbox.createDirectory("other_folder")
        let externalTarget = try sandbox.createDirectory("external_target")
        let symlinkRoot = sandbox.homeURL.appendingPathComponent("multica_workspaces_symlink")
        try FileManager.default.createSymbolicLink(at: symlinkRoot, withDestinationURL: externalTarget)

        let platform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: sandbox.homeURL
        )

        let workspaceRule = ScanRule(
            id: "multica-task-workspaces",
            displayName: "任务工作区",
            path: "multica_workspaces*",
            category: .sessions,
            mode: .taskWorkspaces,
            recommendation: .reviewSuggested,
            explanation: "Multica 任务沙箱",
            safetyProfile: .ephemeralWorkspace,
            workspaceMaxDepth: 2,
            excludeDirNames: [".repos", ".skill-cache", ".task_roots"],
            anyMarkers: [".gc_meta.json"],
            lockFiles: [".task_lock"],
            worktreeSubpath: "workdir"
        )

        let resolvedRoots = workspaceRule.resolveURLs(homeDirectory: sandbox.homeURL, platform: platform)
        XCTAssertEqual(
            Set(resolvedRoots.map { $0.standardizedFileURL.path }),
            Set([defaultRoot.standardizedFileURL.path, hostedRoot.standardizedFileURL.path])
        )
        XCTAssertEqual(
            workspaceRule.resolveURL(homeDirectory: sandbox.homeURL).standardizedFileURL.path,
            defaultRoot.standardizedFileURL.path
        )

        let cacheRule = ScanRule(
            id: "multica-skill-cache",
            displayName: "技能缓存",
            path: "multica_workspaces*/.skill-cache",
            category: .cache,
            mode: .directory,
            recommendation: .recommended,
            explanation: "技能缓存"
        )
        let resolvedCaches = cacheRule.resolveURLs(homeDirectory: sandbox.homeURL, platform: platform)
        XCTAssertEqual(
            resolvedCaches.map { $0.standardizedFileURL.path },
            [hostedRoot.appendingPathComponent(".skill-cache").standardizedFileURL.path]
        )
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter TaskWorkspaceScanAndTrashTests`
Expected: FAIL to compile (`'taskWorkspaces' is not a member of ScanTargetMode`, `resolveURLs` not defined).

- [ ] **Step 3: Update `protocol/rules-v1.schema.json` and `scripts/generate-built-in-rules.py`**

In `protocol/rules-v1.schema.json` under `$defs.ruleFields.properties`:
- Update `mode.enum` to `["directory", "children", "projectSessions", "recursiveFiles", "taskWorkspaces"]`.
- Add:
  ```json
  "safetyProfile": { "enum": ["standard", "ephemeralWorkspace"] },
  "workspaceMaxDepth": { "type": "integer", "minimum": 1, "maximum": 2 },
  "excludeDirNames": { "type": "array", "uniqueItems": true, "items": { "$ref": "#/$defs/text" } },
  "skipHiddenDirs": { "type": "boolean" },
  "anyMarkers": { "type": "array", "minItems": 1, "uniqueItems": true, "items": { "$ref": "#/$defs/text" } },
  "lockFiles": { "type": "array", "uniqueItems": true, "items": { "$ref": "#/$defs/text" } },
  "worktreeSubpath": { "$ref": "#/$defs/text" }
  ```

In `scripts/generate-built-in-rules.py`:
- Update `split_path(path, platform, roots=ROOTS)` to allow at most one trailing `*` on a single path component:
  ```python
  wildcard_count = 0
  for component in components:
      if component in {"", ".", ".."} or any(
          char in '~\\{}:\x00' or ord(char) < 32 for char in component
      ):
          raise ValueError(f"invalid path component in {path!r}")
      if "*" in component:
          if not component.endswith("*") or component.count("*") > 1:
              raise ValueError(f"wildcard must be a single trailing '*' in {path!r}")
          wildcard_count += 1
          if wildcard_count > 1:
              raise ValueError(f"at most one wildcard segment allowed in {path!r}")
          prefix = component[:-1]
          if len(prefix) < 3 or prefix.startswith("."):
              raise ValueError(f"wildcard prefix must be at least 3 non-hidden chars in {path!r}")
          check_part = prefix
      else:
          check_part = component
      if platform == "windows":
          if check_part.rstrip(" .") != check_part or any(char in '*?<>|"' for char in check_part):
              raise ValueError(f"invalid Windows path component in {path!r}")
  ```
- In `compile_rule(rule, platform)`, enforce compile-time safety invariants:
  ```python
  mode = compiled.get("mode")
  safety_profile = compiled.get("safetyProfile", "standard")
  if safety_profile == "ephemeralWorkspace":
      if mode != "taskWorkspaces":
          raise ValueError("ephemeralWorkspace safetyProfile requires mode=taskWorkspaces")
      if not compiled.get("anyMarkers"):
          raise ValueError("ephemeralWorkspace safetyProfile requires non-empty anyMarkers")
      if compiled.get("recommendation") != "reviewSuggested":
          raise ValueError("ephemeralWorkspace safetyProfile must use recommendation=reviewSuggested")
  if mode == "taskWorkspaces" and not compiled.get("anyMarkers"):
      raise ValueError("taskWorkspaces mode requires non-empty anyMarkers")
  ```

- [ ] **Step 4: Update `ScanRule.swift` and `BuiltInRuleCatalog.swift`**

Update `Sources/AICleanerCore/Models/ScanRule.swift`:
- Add `case taskWorkspaces` to `ScanTargetMode`.
- Add `public enum RuleSafetyProfile: String, Codable, Hashable, Sendable { case standard, ephemeralWorkspace }`.
- Add fields with backward-compatible defaults to `ScanRule`:
  - `public let safetyProfile: RuleSafetyProfile` (default `.standard`)
  - `public let workspaceMaxDepth: Int` (default `2`, clamped to `1...2`)
  - `public let excludeDirNames: [String]` (default `[]`)
  - `public let skipHiddenDirs: Bool` (default `true`)
  - `public let anyMarkers: [String]` (default `[]`)
  - `public let lockFiles: [String]` (default `[]`)
  - `public let worktreeSubpath: String?` (default `nil`)
- Update `resolveURL(homeDirectory:)` so any single trailing `*` in a component is stripped when producing the static representative URL (e.g. `multica_workspaces*` -> `multica_workspaces`).
- Implement `public func resolveURLs(homeDirectory: URL, platform: any PlatformAdapter) -> [URL]`:
  - If `!path.contains("*")`: return `[resolveURL(homeDirectory: homeDirectory)]`.
  - Split normalized relative/absolute path into segments before the wildcard segment (`parentPath`), the wildcard prefix (`prefix` without trailing `*`), and segments after the wildcard segment (`suffixComponents`).
  - Guard `prefix.count >= 3` and `!prefix.hasPrefix(".")`.
  - List `parentURL` via `platform.contentsOfDirectory(at: parentURL)`.
  - Filter direct children where `(try? platform.identity(at: child))?.kind == .directory` (never symlinks/reparse points!) and child name has prefix `prefix` (case-insensitive when `platform.pathsAreCaseInsensitive`).
  - For each matched directory, append `suffixComponents` (if non-empty, only keep when `(try? platform.identity(at: candidate)) != nil` so missing subpaths don't trigger false client detection).
  - Return sorted by normalized path for determinism.

Update `Sources/AICleanerCore/Rules/BuiltInRuleCatalog.swift`:
- Decode optional `safetyProfile`, `workspaceMaxDepth`, `excludeDirNames`, `skipHiddenDirs`, `anyMarkers`, `lockFiles`, `worktreeSubpath` on `Rule` and pass them into `ScanRule(...)`.

- [ ] **Step 5: Run tests and rule generator check**

Run:
```bash
python3 scripts/generate-built-in-rules.py --check
swift test --filter TaskWorkspaceScanAndTrashTests
```
Expected: Both PASS.

- [ ] **Step 6: Commit**

```bash
git add protocol/rules-v1.schema.json scripts/generate-built-in-rules.py \
  Sources/AICleanerCore/Models/ScanRule.swift Sources/AICleanerCore/Rules/BuiltInRuleCatalog.swift \
  Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift
git commit -m "feat(rules): support bounded prefix roots and taskWorkspaces schema"
```

---

### Task 2: `GitWorktreeService` (Read-Only Inspection + Post-Trash `git worktree prune`)

**Files:**
- Create: `Sources/AICleanerCore/Services/GitWorktreeService.swift`
- Test: `Tests/AICleanerCoreTests/GitWorktreeServiceTests.swift`

**Interfaces:**
- Consumes: `PlatformAdapter`, `ProcessLaunching`, `SystemProcessLauncher` (from `PackageManagerRunner.swift`)
- Produces:
  - `public struct GitWorktreeInfo: Equatable, Sendable { public let worktreeURL: URL; public let gitDirURL: URL; public let commonGitDirURL: URL; public let isLocked: Bool; public let hasUncommittedChanges: Bool? }`
  - `public struct GitWorktreeService: Sendable`
    - `public init(platform: any PlatformAdapter = HostPlatformAdapter.shared, launcher: any ProcessLaunching = SystemProcessLauncher(), gitExecutableOverride: URL? = nil)`
    - `public func inspectWorktree(at worktreeURL: URL, checkDirtyStatus: Bool = true) -> GitWorktreeInfo?`
    - `public func pruneWorktree(info: GitWorktreeInfo) -> Bool`

- [ ] **Step 1: Write failing tests for `GitWorktreeService`**

Create `Tests/AICleanerCoreTests/GitWorktreeServiceTests.swift` testing:
1. Real git repo + `git worktree add` in `TestSandbox`:
   - `inspectWorktree` returns `isLocked == false`, `hasUncommittedChanges == false`, valid `gitDirURL` and `commonGitDirURL`.
   - Modifying/adding a file in the worktree makes `hasUncommittedChanges == true` AND does NOT create `.git/index.lock` (`GIT_OPTIONAL_LOCKS=0`).
   - Running `git worktree lock` makes `isLocked == true`.
   - Moving the worktree directory away (simulating Trash) and calling `pruneWorktree(info:)` removes `gitDirURL` and clears the worktree from `git worktree list` (and releases the branch!).
2. Non-worktree primary repo (where `.git` is a directory, not a regular file): `inspectWorktree` returns `nil`.
3. Symlink `.git`: `inspectWorktree` returns `nil`.
4. Mock `ProcessLaunching` test verifying exact `argv` (`["-C", ..., "status", "--porcelain", "--untracked-files=normal"]` with `GIT_OPTIONAL_LOCKS=0`, and `["--git-dir", ..., "worktree", "prune"]`).

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter GitWorktreeServiceTests`
Expected: FAIL to compile (`GitWorktreeService` not defined).

- [ ] **Step 3: Implement `Sources/AICleanerCore/Services/GitWorktreeService.swift`**

Key implementation details:
- `inspectWorktree(at worktreeURL: URL, checkDirtyStatus: Bool)`:
  1. `let dotGitURL = worktreeURL.appendingPathComponent(".git")`
  2. Require `(try? platform.identity(at: dotGitURL))?.kind == .regular`.
  3. Read up to 4096 bytes via `platform.openReadOnlyRegularFile(at: dotGitURL)`.
  4. Parse first line trimming whitespace/newlines; must start with `"gitdir:"`.
  5. Resolve raw path (relative to `worktreeURL` if not absolute) → `gitDirURL`.
  6. Require `(try? platform.identity(at: gitDirURL))?.kind == .directory`.
  7. Verify `gitDirURL` is actually a linked worktree admin dir: read `<gitDirURL>/commondir` via `openReadOnlyRegularFile` (must be `.regular`), resolve relative to `gitDirURL` → `commonGitDirURL`, verify `(try? platform.identity(at: commonGitDirURL))?.kind == .directory`. Also verify `gitDirURL.deletingLastPathComponent().lastPathComponent == "worktrees"`.
  8. `let isLocked = (try? platform.identity(at: gitDirURL.appendingPathComponent("locked"))) != nil`.
  9. If `checkDirtyStatus && !isLocked`, locate `git` binary in trusted directories (`/usr/bin/git`, `/opt/homebrew/bin/git`, `/usr/local/bin/git`, plus `gitExecutableOverride`; on Windows `C:\Program Files\Git\cmd\git.exe` / `Program Files (x86)`), run:
     - `arguments: ["-C", PlatformPath.fileSystemPath(for: worktreeURL), "status", "--porcelain", "--untracked-files=normal"]`
     - `environment: ["GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C", "PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"]`
     - `timeout: 5`, `outputLimit: 8192`
     - If `result?.succeeded == true`: `hasUncommittedChanges = !result.standardOutput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty`.
- `pruneWorktree(info: GitWorktreeInfo) -> Bool`:
  1. Verify worktree directory is gone: `(try? platform.identity(at: info.worktreeURL)) == nil`.
  2. Verify `<info.gitDirURL>/locked` does NOT exist.
  3. Locate `git` binary, run:
     - `arguments: ["--git-dir", PlatformPath.fileSystemPath(for: info.commonGitDirURL), "worktree", "prune"]`
     - `timeout: 10`, `outputLimit: 8192`
  4. Return `result?.succeeded == true`.

- [ ] **Step 4: Run `GitWorktreeServiceTests`**

Run: `swift test --filter GitWorktreeServiceTests`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Services/GitWorktreeService.swift \
  Tests/AICleanerCoreTests/GitWorktreeServiceTests.swift
git commit -m "feat(core): add read-only GitWorktreeService with safe post-trash prune"
```

---

### Task 3: `SafetyGuard` `ephemeralWorkspace` Profile & `DirectorySizer` Integration

**Files:**
- Modify: `Sources/AICleanerCore/Rules/SafetyGuard.swift`
- Modify: `Sources/AICleanerCore/Services/DirectorySizer.swift`
- Test: `Tests/AICleanerCoreTests/SafetyGuardTests.swift` (or `TaskWorkspaceScanAndTrashTests.swift`)

**Interfaces:**
- Consumes: `RuleSafetyProfile`
- Produces:
  - `SafetyGuard.validateTarget(_ url: URL, fileManager: FileManager = .default, safetyProfile: RuleSafetyProfile = .standard) -> SafetyDecision`
  - `SafetyGuard.validateDescendant(at url: URL, identity: FileIdentity, allowUserOverride: Bool = false, safetyProfile: RuleSafetyProfile = .standard) -> SafetyDecision`
  - `SafetyGuard.validateTargetRecursively(_ url: URL, fileManager: FileManager = .default, allowUserOverride: Bool = false, safetyProfile: RuleSafetyProfile = .standard, isCancelled: @Sendable () -> Bool = { false }) -> SafetyDecision`
  - `DirectorySizer.inspect(url:safetyGuard:safetyProfile:fileManager:descendantValidator:isCancelled:)`

- [ ] **Step 1: Write failing tests for `.ephemeralWorkspace` vs `.standard` safety boundaries**

Add tests in `Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift` verifying:
1. Under `.standard`: a directory containing `.git/`, `AGENTS.md`, `config.json`, `oauth.ts`, `auth.json`, or a symlink to `~/.codex/auth.json` is BLOCKED.
2. Under `.ephemeralWorkspace`:
   - A task dir containing `workdir/.git` (file), `workdir/AGENTS.md`, `workdir/config.json`, `workdir/src/oauth.ts`, `workdir/test.sqlite`, `codex-home/auth.json` (copy OR symlink to `~/.codex/auth.json`) is ALLOWED.
   - A task dir containing `.ssh/` or `.gnupg/` or `foo.sock` or a symlink pointing into `~/.ssh/id_rsa` is STILL BLOCKED!
   - Attempting to validate `~` or `~/.codex/worktrees` (root container) or `~/.ssh` under `.ephemeralWorkspace` is STILL BLOCKED!

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter TaskWorkspaceScanAndTrashTests`
Expected: FAIL to compile (`safetyProfile` argument not found).

- [ ] **Step 3: Implement `RuleSafetyProfile` handling in `SafetyGuard.swift` and `DirectorySizer.swift`**

In `Sources/AICleanerCore/Rules/SafetyGuard.swift`:
- Add `".codex/worktrees"` and `".cursor/worktrees"` to `blockedExactUserRoots` so those containers can NEVER be deleted as a whole.
- Add `safetyProfile: RuleSafetyProfile = .standard` to `validateTarget`, `validateDescendant`, `validateTargetRecursively` (keep existing default `.standard` so all callers stay source-compatible!).
- In `validateDescendant`:
  - Always run `validateNode(at: url, identity: identity)` (special nodes, Windows reparse/hidden-system/file lock).
  - When `safetyProfile == .ephemeralWorkspace`:
    - Call `validateHardProtection(path: PlatformPath.normalize(url), allowUserOverride: true)` — notice `allowUserOverride: true` in `validateHardProtection` ALREADY enforces ALL platform policy system/sync boundaries, `systemProtectedStorageNames` (`keychains`, `.ssh`, `.gnupg`), and `.sock` sockets, while skipping client-app soft/credential filename heuristics!
  - When `safetyProfile == .standard`: exact existing behavior.
- In `validateTargetRecursively`:
  - Thread `safetyProfile` into `validateTarget` and `validateDescendant`.
  - For child symlinks when `safetyProfile == .ephemeralWorkspace`: call `validateHardProtection(path: resolvedNormalized, allowUserOverride: true)` (still blocks symlinks to `.ssh`/`.gnupg`/Keychains/system roots, still checks `validateSpecialNode`, NEVER traverses into symlinks, and allows symlinks to `~/.codex/auth.json` since trashing removes only the symlink itself).
- In `validateTarget`:
  - When `safetyProfile == .ephemeralWorkspace`, still run `validateBasePath(url, allowHomeSubdirectoryRoots: false, allowUserOverride: false)`, `validateNode`, and symlink-outside check, and skip `validateSoftProtection` on the validated task folder itself.

In `Sources/AICleanerCore/Services/DirectorySizer.swift`:
- Add `safetyProfile: RuleSafetyProfile = .standard` to `inspect(...)` and pass it into `safetyGuard.validateDescendant(at: childURL, identity: identity, safetyProfile: safetyProfile)`.

- [ ] **Step 4: Run tests**

Run: `swift test --filter "SafetyGuardTests|PlatformSafetyGuardTests|DirectorySizerTests|TaskWorkspaceScanAndTrashTests"`
Expected: ALL PASS.

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Rules/SafetyGuard.swift \
  Sources/AICleanerCore/Services/DirectorySizer.swift \
  Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift
git commit -m "feat(safety): add ephemeralWorkspace safety profile for validated task sandboxes"
```

---

### Task 4: `CleanableItem`, `SessionMetadataReader`, `ScanEngine` (`taskWorkspaces`) & `TrashCleaner`

**Files:**
- Modify: `Sources/AICleanerCore/Models/CleanableItem.swift`
- Modify: `Sources/AICleanerCore/Services/SessionMetadataReader.swift`
- Modify: `Sources/AICleanerCore/Services/ScanEngine.swift`
- Modify: `Sources/AICleanerCore/Services/TrashCleaner.swift`
- Test: `Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift`

**Interfaces:**
- `CleanableItem` adds (with defaults):
  - `public let safetyProfile: RuleSafetyProfile = .standard`
  - `public let activeLockFileNames: [String] = []`
  - `public let worktreeSubpath: String? = nil`
- `ScanEngine` accepts optional `gitWorktreeService: GitWorktreeService? = nil` (defaults to `GitWorktreeService(platform: base)`).
- `TrashCleaner` accepts optional `gitWorktreeService: GitWorktreeService? = nil` (defaults to `GitWorktreeService(platform: safetyGuard.platform)`).

- [ ] **Step 1: Write failing end-to-end tests for Multica task workspace scan + trash + worktree prune**

Add tests in `Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift`:
1. `testScanEngineDiscoversMulticaTaskWorkspacesAndSkipsActiveLockedOrNonMarkerDirs`:
   - Create `~/multica_workspaces_desktop-api.multica.ai/`:
     - `.repos/ai-cleaner.git` (real bare repo)
     - `.skill-cache/skill.bin` (should NOT be treated as project)
     - `.task_roots/meta.json` (should NOT be treated as project)
     - `ai-cleaner-e6d4d93c2628/task-completed/`:
       - `.gc_meta.json` (`{"completed_at": "2026-11-01T00:00:00Z"}`)
       - `.task_lock` (0 bytes, NOT locked)
       - `codex-home/auth.json` (symlink to `~/.codex/auth.json`)
       - `workdir/` (real git worktree created from `.repos/ai-cleaner.git`, clean status, contains `AGENTS.md`, `config.json`, `src/oauth.ts`, `.build/big.bin`)
     - `ai-cleaner-e6d4d93c2628/task-dirty/`:
       - `.gc_meta.json`, `workdir/` (real git worktree with uncommitted file `dirty.txt`) -> scanned with `requiresIndividualSelection == true` and `safetyNoteMessage?.key == "core.workspace.uncommittedChanges"`!
     - `ai-cleaner-e6d4d93c2628/task-running/`:
       - `.task_owner`, `.task_lock` (mocked via `SandboxPlatformAdapter` `hasActiveFileLock` returning `true`) -> skipped by scanner!
     - `ai-cleaner-e6d4d93c2628/task-git-locked/`:
       - `.gc_meta.json`, `workdir/` (git worktree with `git worktree lock`) -> skipped by scanner!
     - `ai-cleaner-e6d4d93c2628/random-folder/` (no markers) -> skipped by scanner!
   - Assert `task-completed` and `task-dirty` ARE discovered, with `sessionProjectName == "ai-cleaner"`, friendly displayName, `recommendation == .reviewSuggested`, `safetyProfile == .ephemeralWorkspace`, and `cleanupSnapshot != nil`.
2. `testTrashCleanerMovesTaskWorkspaceToTrashAndPrunesWorktreeAndProtectsActiveLock`:
   - Trash `task-completed` via `TrashCleaner`:
     - Verify `task-completed` was moved to trash (NOT deleted permanently; files intact in trash).
     - Verify `~/.codex/auth.json` (target of symlink inside `codex-home`) is completely untouched!
     - Verify `.repos/ai-cleaner.git/worktrees/<name>` was pruned cleanly and branch is no longer locked!
   - Attempt to trash an item whose `.task_lock` becomes active between scan and trash -> blocked in `skippedProtectedItems` with `safety.workspace.activeTaskLock`!
   - Attempt to trash an item whose git worktree becomes locked between scan and trash -> blocked in `skippedProtectedItems` with `safety.worktree.locked`!

- [ ] **Step 2: Run test to verify it fails**

Run: `swift test --filter TaskWorkspaceScanAndTrashTests`
Expected: FAIL.

- [ ] **Step 3: Implement `CleanableItem`, `SessionMetadataReader`, `ScanEngine`, and `TrashCleaner` changes**

1. **`CleanableItem.swift`**:
   - Add `safetyProfile`, `activeLockFileNames`, `worktreeSubpath` properties + init defaults + preserve them in `applyingProjectProtection()`.
2. **`SessionMetadataReader.swift`**:
   - Add `struct TaskWorkspaceMetadata` / `func taskWorkspaceMetadata(itemURL:parentFolderName:worktreeInfo:fileManager:) -> SessionItemMetadata`:
     - Clean project name: if `parentFolderName` has trailing `-[0-9a-f]{8,}` (like `ai-cleaner-e6d4d93c2628`), strip the hex suffix (`ai-cleaner`); fallback to `worktreeInfo?.commonGitDirURL` repo name (stripping `.git`) or `parentFolderName`.
     - If `.gc_meta.json` exists, read bounded (<= 16 KB) JSON to detect completion (`completed_at` / `issue_identifier` / `status`).
     - Compose friendly `displayName`: `"\(projectName) · \(itemURL.lastPathComponent)"` (or `itemURL.lastPathComponent` if identical).
3. **`ScanEngine.swift`**:
   - Add `public let gitWorktreeService: GitWorktreeService`.
   - In `scanProfile`, replace single `let targetURL = rule.resolveURL(...)` with:
     `let targetURLs = rule.resolveURLs(homeDirectory: homeDirectory, platform: platform)` and iterate `for targetURL in targetURLs`.
   - When `inspection.protectedDescendantReason != nil`, emit a structured `CoreLogger.shared.debug("跳过含受保护后代的目录", metadata: ...)` for observability.
   - Implement `case .taskWorkspaces`:
     - Validate container via `safetyGuard.validateBuiltInContainer(targetURL)`.
     - Collect candidate directories up to `rule.workspaceMaxDepth` (1..2):
       - Skip `.DS_Store`, `rule.excludeDirNames`, dot-dirs when `rule.skipHiddenDirs`, symlinks/non-directories, excluded paths.
       - Helper `matchesAnyMarker(dirURL, markers: rule.anyMarkers, worktreeSubpath: rule.worktreeSubpath)`:
         - For marker `".git"`: require `(try? platform.identity(at: dirURL.appendingPathComponent(".git")))?.kind == .regular` (linked worktree only, never a primary `.git/` directory!).
         - For other markers (`.gc_meta.json`, `.multica_sidecar_manifest.json`, `.task_owner`): require `(try? platform.identity(at: dirURL.appendingPathComponent(marker))) != nil`.
       - If a depth-1 directory matches `anyMarkers`, collect it and do NOT descend further into it; otherwise if `rule.workspaceMaxDepth >= 2`, descend into its subdirectories and check `anyMarkers`.
     - For each matched task directory:
       - Check `rule.lockFiles`: if any lock file exists and `platform.hasActiveFileLock(at: lockURL)` is `true` -> log & skip (`continue`).
       - Check `safetyGuard.validateTarget(taskURL, fileManager: fileManager, safetyProfile: rule.safetyProfile)`.
       - If `let subpath = rule.worktreeSubpath`:
         - `let wtURL = subpath == "." ? taskURL : taskURL.appendingPathComponent(subpath)`
         - `worktreeInfo = gitWorktreeService.inspectWorktree(at: wtURL, checkDirtyStatus: true)`
         - If `worktreeInfo?.isLocked == true` -> `skippedProtectedCount += 1`, log & skip.
       - Run `sizer.inspect(url: taskURL, safetyGuard: safetyGuard, safetyProfile: rule.safetyProfile, fileManager: fileManager, isCancelled: isCancelled)`.
       - If `inspection.protectedDescendantReason != nil` -> log & `skippedProtectedCount += 1`, skip.
       - Determine `requiresIndividualSelection` and `safetyNote` / `safetyNoteMessage`:
         - `hasGCCompletedMarker`: `.gc_meta.json` exists in `taskURL`.
         - If `worktreeInfo?.hasUncommittedChanges == true`:
           - `requiresIndividualSelection = true`
           - `safetyNote = "工作树包含未提交改动，请确认无需保留后再逐条勾选；移入废纸篓后将自动注销 Git worktree 登记。"`
           - `safetyNoteMessage = LocalizedMessage(key: "core.workspace.uncommittedChanges")`
         - Else if `worktreeInfo != nil && hasGCCompletedMarker`:
           - `requiresIndividualSelection = false`
           - `safetyNote = "已完成的历史任务沙箱，移入废纸篓后将自动清理对应的 Git worktree 登记，确认无需保留后可勾选清理。"`
           - `safetyNoteMessage = LocalizedMessage(key: "core.workspace.completedWorktree")`
         - Else if `worktreeInfo != nil`:
           - `requiresIndividualSelection = true`
           - `safetyNote = "隔离 Git worktree 工作目录，移入废纸篓后将自动注销主仓库 worktree 登记，请确认分支已合并后再逐条勾选。"`
           - `safetyNoteMessage = LocalizedMessage(key: "core.workspace.gitWorktree")`
         - Else if `hasGCCompletedMarker`:
           - `requiresIndividualSelection = false`
           - `safetyNote = "已完成的历史任务沙箱目录，确认无需保留后可勾选移入废纸篓。"`
           - `safetyNoteMessage = LocalizedMessage(key: "core.workspace.completed")`
         - Else:
           - `requiresIndividualSelection = true`
           - Use `rule.explanation`.
       - Capture `FileCleanupSnapshot`, emit `CleanableItem` with `recommendation: .reviewSuggested`, `safetyProfile: rule.safetyProfile`, `activeLockFileNames: rule.lockFiles`, `worktreeSubpath: rule.worktreeSubpath`.
4. **`TrashCleaner.swift`**:
   - Add `public let gitWorktreeService: GitWorktreeService`.
   - Pass `safetyProfile: item.safetyProfile` to `safetyGuard.validateTarget` and `safetyGuard.validateTargetRecursively`.
   - Before trashing, check `item.activeLockFileNames`: if any lock file holds an active OS lock via `platform.hasActiveFileLock(at:)`, append to `skippedProtected` with key `"safety.workspace.activeTaskLock"` ("任务目录正在被进程使用（检测到活跃锁文件），请等待任务结束后再清理").
   - Before trashing, if `let subpath = item.worktreeSubpath`:
     - Inspect worktree (`checkDirtyStatus: false` to stay fast): if `info.isLocked`, append to `skippedProtected` with key `"safety.worktree.locked"` ("Git worktree 已被锁定，请先解除锁定后再清理").
     - Retain `pendingPruneInfo = info`.
   - After `performer.trashItem(at: url)` succeeds, if `let info = pendingPruneInfo`:
     - Call `_ = gitWorktreeService.pruneWorktree(info: info)` (log warning if `false`, do not fail the already-succeeded trash).

- [ ] **Step 4: Run full Swift test suite for Core**

Run: `swift test --filter "TaskWorkspaceScanAndTrashTests|GitWorktreeServiceTests|ScanEngineTests|TrashCleanerTests"`
Expected: ALL PASS.

- [ ] **Step 5: Commit**

```bash
git add Sources/AICleanerCore/Models/CleanableItem.swift \
  Sources/AICleanerCore/Services/SessionMetadataReader.swift \
  Sources/AICleanerCore/Services/ScanEngine.swift \
  Sources/AICleanerCore/Services/TrashCleaner.swift \
  Tests/AICleanerCoreTests/TaskWorkspaceScanAndTrashTests.swift
git commit -m "feat(core): scan task workspaces with flock detection and post-trash worktree prune"
```

---

### Task 5: Built-in Rules (Multica, Codex, Cursor), i18n & Codegen Verification

**Files:**
- Modify: `rules/macos.json`, `rules/windows.json`, `rules/linux.json`
- Modify: `rules/i18n/en.json`
- Modify: `apps/desktop/src/i18n/messages/zh-CN.ts`, `apps/desktop/src/i18n/messages/en.ts`
- Regenerate: `Sources/AICleanerCore/Rules/EmbeddedBuiltInRules.swift`, `apps/desktop/src/i18n/rules.en.generated.ts`, `apps/desktop/src/lib/client-branding.generated.ts`
- Modify: `Tests/AICleanerCoreTests/BuiltInRulesAndEndToEndTests.swift`, `Tests/AICleanerCoreTests/PortableRulePackTests.swift`

- [ ] **Step 1: Add Multica, Codex, and Cursor workspace/worktree rules to `rules/{macos,windows,linux}.json`**

For **Multica** (all 3 platforms):
- `multica-task-workspaces`:
  ```json
  {
    "id": "multica-task-workspaces",
    "displayName": "任务沙箱工作区 (multica_workspaces)",
    "path": "{home}/multica_workspaces*",
    "category": "sessions",
    "mode": "taskWorkspaces",
    "recommendation": "reviewSuggested",
    "safetyProfile": "ephemeralWorkspace",
    "workspaceMaxDepth": 2,
    "excludeDirNames": [".repos", ".skill-cache", ".task_roots"],
    "anyMarkers": [".gc_meta.json", ".multica_sidecar_manifest.json", ".task_owner"],
    "lockFiles": [".task_lock"],
    "worktreeSubpath": "workdir",
    "explanation": "Multica 为每次代理任务生成的隔离沙箱与 Git worktree，自动跳过运行中任务，移入废纸篓后同步注销 worktree 登记。",
    "verification": "source",
    "evidence": "multica-ai/multica daemon execenv ~/multica_workspaces* per-task workdir + .gc_meta.json + .task_lock"
  }
  ```
  (Omit `verification`/`evidence` only if macOS pack omits them, or include as schema allows.)
- `multica-skill-cache`:
  - `path: "{home}/multica_workspaces*/.skill-cache"`, `category: "cache"`, `mode: "directory"`, `recommendation: "recommended"`, `verification: "source"`.
- `multica-protected-repos`:
  - `path: "{home}/multica_workspaces*/.repos"`, `protected: true`.

For **Codex** (all 3 platforms):
- Replace `codex-protected-worktrees` with `codex-worktrees` (remove `codex-protected-worktrees` from `rules/i18n/en.json` as well so `--check` finds no orphans):
  ```json
  {
    "id": "codex-worktrees",
    "displayName": "Git 代码工作树 (worktrees)",
    "path": "{home}/.codex/worktrees",
    "category": "sessions",
    "mode": "taskWorkspaces",
    "recommendation": "reviewSuggested",
    "safetyProfile": "ephemeralWorkspace",
    "workspaceMaxDepth": 2,
    "anyMarkers": [".git"],
    "worktreeSubpath": ".",
    "explanation": "Codex 为独立任务创建的 Git Worktree 副本，仅允许逐条勾选并在移入废纸篓后自动注销主仓库 worktree 登记。",
    "verification": "source",
    "evidence": "openai/codex managed worktrees under ~/.codex/worktrees/<id>/<repo>"
  }
  ```

For **Cursor** (all 3 platforms):
- Add `cursor-worktrees`:
  ```json
  {
    "id": "cursor-worktrees",
    "displayName": "并行代理工作树 (worktrees)",
    "path": "{home}/.cursor/worktrees",
    "category": "sessions",
    "mode": "taskWorkspaces",
    "recommendation": "reviewSuggested",
    "safetyProfile": "ephemeralWorkspace",
    "workspaceMaxDepth": 2,
    "anyMarkers": [".git"],
    "worktreeSubpath": ".",
    "explanation": "Cursor Parallel Agents 创建的 Git Worktree 工作副本，仅允许逐条勾选并在移入废纸篓后自动注销主仓库 worktree 登记。",
    "verification": "docs",
    "evidence": "Cursor Parallel Agents docs ~/.cursor/worktrees"
  }
  ```

- [ ] **Step 2: Add English rule copy in `rules/i18n/en.json` and UI message keys in `zh-CN.ts` / `en.ts`**

Add keys in `apps/desktop/src/i18n/messages/zh-CN.ts` and `apps/desktop/src/i18n/messages/en.ts`:
- `core.workspace.uncommittedChanges`
- `core.workspace.completedWorktree`
- `core.workspace.gitWorktree`
- `core.workspace.completed`
- `safety.workspace.activeTaskLock`
- `safety.worktree.locked`

- [ ] **Step 3: Regenerate built-in rules and update rule integrity tests**

Run: `python3 scripts/generate-built-in-rules.py`
Update the `switch rule.mode` blocks in `Tests/AICleanerCoreTests/BuiltInRulesAndEndToEndTests.swift` and `Tests/AICleanerCoreTests/PortableRulePackTests.swift` to include `.taskWorkspaces` alongside `.children, .projectSessions, .recursiveFiles`.

- [ ] **Step 4: Run full cross-stack verification**

Run:
```bash
python3 scripts/generate-built-in-rules.py --check
swift test
swift build --product aicleaner-core
cd apps/desktop && npm run typecheck && npm test && npm run build
cd apps/desktop/src-tauri && cargo test
```
Expected: ALL gates PASS with zero errors.

- [ ] **Step 5: Commit**

```bash
git add rules/ Sources/AICleanerCore/Rules/EmbeddedBuiltInRules.swift \
  apps/desktop/src/i18n/ apps/desktop/src/lib/client-branding.generated.ts \
  Tests/AICleanerCoreTests/BuiltInRulesAndEndToEndTests.swift \
  Tests/AICleanerCoreTests/PortableRulePackTests.swift
git commit -m "feat(rules): add Multica task workspaces and Codex/Cursor safe worktree rules"
```
