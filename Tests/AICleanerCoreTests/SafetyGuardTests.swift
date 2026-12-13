import AICleanerCore
import Foundation
import XCTest
#if os(Windows)
import CPlatformSupport
#endif

final class SafetyGuardTests: XCTestCase {
    private var sandbox: TestSandbox!
    private var safetyGuard: SafetyGuard!

    override func setUpWithError() throws {
        sandbox = try TestSandbox(prefix: "SafetyGuardTests")
        safetyGuard = SafetyGuard(homeDirectory: sandbox.homeURL)
    }

    override func tearDown() {
        sandbox?.cleanup()
        sandbox = nil
        safetyGuard = nil
    }

    func testBlocksSystemAndHomeRootPaths() {
        #if os(Windows)
        let systemURLs = [HostPlatformAdapter.shared.startupVolumeURL]
        #else
        let systemURLs = [
            URL(fileURLWithPath: "/"),
            URL(fileURLWithPath: "/System"),
            URL(fileURLWithPath: "/System/Library"),
            URL(fileURLWithPath: "/usr/bin"),
            URL(fileURLWithPath: "/etc/hosts")
        ]
        #endif
        let blockedURLs = systemURLs + [
            sandbox.homeURL,
            sandbox.homeURL.appendingPathComponent("Desktop"),
            sandbox.homeURL.appendingPathComponent("Documents"),
            sandbox.homeURL.appendingPathComponent("Downloads"),
            sandbox.homeURL.appendingPathComponent(".ssh/id_rsa"),
            sandbox.homeURL.appendingPathComponent("Library/Keychains/login.keychain-db"),
            sandbox.homeURL.appendingPathComponent("Library/Preferences/com.example.plist"),
            sandbox.homeURL.appendingPathComponent("Library/HTTPStorages/com.openai.chat")
        ]

        for url in blockedURLs {
            let decision = safetyGuard.validateTarget(url)
            XCTAssertFalse(decision.isAllowed, "预期应拦截高风险路径：\(url.path)")
        }
    }

    func testBlocksAIClientRootDirectories() throws {
        let clientRoots = [
            try sandbox.createDirectory(relativeToHome: ".claude"),
            try sandbox.createDirectory(relativeToHome: ".codex"),
            try sandbox.createDirectory(relativeToHome: ".cursor"),
            try sandbox.createDirectory(relativeToHome: "Library/Application Support/Cursor"),
            try sandbox.createDirectory(relativeToHome: "Library/Application Support/Claude"),
            try sandbox.createDirectory(relativeToHome: "Library/Application Support/Codex")
        ]

        for root in clientRoots {
            XCTAssertFalse(
                safetyGuard.validateTarget(root).isAllowed,
                "客户端根目录不应允许整体清理：\(root.path)"
            )
        }
    }

    func testBlocksCredentialsConfigsAndDatabases() throws {
        let protectedFiles = [
            ".claude/settings.json",
            ".claude/CLAUDE.md",
            ".codex/auth.json",
            ".codex/auth.json.backup-20260101",
            ".codex/config.toml",
            ".codex/memories_1.sqlite",
            ".local/share/opencode/opencode.db",
            ".local/share/opencode/opencode.db-wal",
            "custom-temp/.env",
            "custom-temp/.env.production",
            "custom-temp/my_openai_api_key.txt",
            "custom-temp/oauth_token.json",
            "custom-temp/client_secret.yaml",
            "custom-temp/private.pem",
            "Library/Application Support/Claude/claude_desktop_config.json",
            "Library/Application Support/Cursor/Cookies",
            "Library/Application Support/Cursor/state.vscdb"
        ]

        for relative in protectedFiles {
            let url = try sandbox.createFile(relativeToHome: relative, byteCount: 64)
            let decision = safetyGuard.validateTarget(url)
            XCTAssertFalse(decision.isAllowed, "预期应保护敏感文件：\(relative)")
        }

        let protectedDirs = [
            "Library/Application Support/Cursor/Local Storage",
            "Library/Application Support/Cursor/Session Storage",
            "Library/Application Support/Cursor/IndexedDB",
            "Library/Application Support/Cursor/globalStorage",
            ".claude/projects",
            ".claude/skills",
            ".codex/memories"
        ]

        for relative in protectedDirs {
            let url = try sandbox.createDirectory(relativeToHome: relative)
            let decision = safetyGuard.validateTarget(url)
            XCTAssertFalse(decision.isAllowed, "预期应保护关键数据目录：\(relative)")
        }
    }

    func testAllowsSafeCacheLogAndTempDirectoriesAndURLCacheException() throws {
        let safeDirs = [
            try sandbox.createDirectory(relativeToHome: ".claude/paste-cache"),
            try sandbox.createDirectory(relativeToHome: ".claude/debug"),
            try sandbox.createDirectory(relativeToHome: "Library/Application Support/Cursor/GPUCache"),
            try sandbox.createDirectory(relativeToHome: "Library/Application Support/Codex/Crashpad"),
            try sandbox.createDirectory(relativeToHome: "Library/Caches/com.openai.codex")
        ]

        for dir in safeDirs {
            XCTAssertTrue(
                safetyGuard.validateTarget(dir).isAllowed,
                "合法缓存/日志目录应允许扫描：\(dir.path)"
            )
        }

        // ~/Library/Caches 内的 macOS URLCache Cache.db 应允许，但其他目录的 Cache.db 仍须拦截
        let urlCacheDB = try sandbox.createFile(
            relativeToHome: "Library/Caches/com.openai.codex/Cache.db",
            byteCount: 256
        )
        XCTAssertTrue(safetyGuard.validateEntry(url: urlCacheDB, isDirectory: false).isAllowed)

        let customDB = try sandbox.createFile(relativeToHome: "custom-dir/Cache.db", byteCount: 256)
        XCTAssertFalse(safetyGuard.validateEntry(url: customDB, isDirectory: false).isAllowed)
    }

    func testBlocksSymlinkPointingOutsideOrToProtectedFile() throws {
        let secretFile = try sandbox.createFile(relativeToHome: "vault/auth.json", byteCount: 64)
        let benignOutside = try sandbox.createFile(relativeToHome: "outside/normal.log", byteCount: 64)

        let linkToSecret = try sandbox.createSymlink(
            relativeToHome: ".claude/debug/sneaky.log",
            destination: secretFile
        )
        let linkOutside = try sandbox.createSymlink(
            relativeToHome: ".claude/debug/escape.log",
            destination: benignOutside
        )

        XCTAssertFalse(safetyGuard.validateTarget(linkToSecret).isAllowed)
        XCTAssertFalse(safetyGuard.validateTarget(linkOutside).isAllowed)
    }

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
        // 不变量：Windows 上 `.skillMount` 绝不放行重解析点。
        // `validateBasePath` 中的 `windowsReparseBoundary` 会连同目标节点自身一并检查，因此会先于
        // `.skillMount` 分支返回 `safety.windows.pathContainsReparse`；若走入 `.skillMount` 分支则返回
        // `safety.windows.reparseProtected`。两者都代表 Windows 重解析点保护生效。
        XCTAssertFalse(decision.isAllowed, "Windows 上 .skillMount 不得放行重解析点")
        XCTAssertTrue(
            ["safety.windows.reparseProtected", "safety.windows.pathContainsReparse"]
                .contains(decision.localizedReason?.key ?? ""),
            "Unexpected Windows block key: \(String(describing: decision.localizedReason?.key))"
        )
        #else
        throw XCTSkip("Windows-only reparse-point protection")
        #endif
    }

    func testSkillMountRootKeysIncludesOnlyCleanableSkillsRoots() throws {
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let allowedURL = sandbox.homeURL.appendingPathComponent(".trae/skills", isDirectory: true)
        let unverifiedURL = sandbox.homeURL.appendingPathComponent(".unverified/skills", isDirectory: true)
        let mcpURL = sandbox.homeURL.appendingPathComponent(".claude/mcp.json")
        let sources = [
            ResolvedInventorySource(
                sourceID: "s-allowed",
                clientID: "trae",
                kind: .skillsRoot,
                url: allowedURL,
                trust: .builtIn,
                allowsCleanup: true
            ),
            ResolvedInventorySource(
                sourceID: "s-unverified",
                clientID: "local-plugin",
                kind: .skillsRoot,
                url: unverifiedURL,
                trust: .localUnverified,
                allowsCleanup: false
            ),
            ResolvedInventorySource(
                sourceID: "s-mcp",
                clientID: "claude-code",
                kind: .mcpConfig,
                url: mcpURL,
                trust: .builtIn,
                allowsCleanup: true
            ),
        ]

        let keys = SafetyGuard.skillMountRootKeys(from: sources, platform: platform)
        let allowedKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(allowedURL),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        let unverifiedKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(unverifiedURL),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        let mcpKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(mcpURL),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        XCTAssertTrue(keys.contains(allowedKey))
        XCTAssertFalse(keys.contains(unverifiedKey))
        XCTAssertFalse(keys.contains(mcpKey))
    }

    func testSkillMountBlocksDanglingLinkPointingToHardProtectedTarget() throws {
        #if os(Windows)
        throw XCTSkip("dangling-link cleanup is macOS/Linux only")
        #else
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let sshLink = sandbox.homeURL.appendingPathComponent(".trae/skills/dangling-ssh")
        try FileManager.default.createSymbolicLink(
            atPath: sshLink.path,
            withDestinationPath: "../../.ssh/id_rsa_missing"
        )
        let decision = SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
            .withSkillMountRoots(traeRootKey(sandbox, platform))
            .validateTarget(sshLink, safetyProfile: .skillMount)
        XCTAssertFalse(decision.isAllowed, "dangling link targeting hard-protected ~/.ssh path must be blocked")
        #endif
    }

    func testSkillCopyAllowsConfigYmlInsideVerifiedRootButBlocksHardProtectedAndOutsideRoot() throws {
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let guardWithRoots = SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
            .withSkillMountRoots(traeRootKey(sandbox, platform))

        let skillDir = sandbox.homeURL.appendingPathComponent(".trae/skills/real-dir", isDirectory: true)
        let nestedGH = skillDir.appendingPathComponent(".github/ISSUE_TEMPLATE", isDirectory: true)
        try FileManager.default.createDirectory(at: nestedGH, withIntermediateDirectories: true)
        try Data("blank_issues_enabled: false\n".utf8).write(to: nestedGH.appendingPathComponent("config.yml"))

        // Allowed under .skillCopy inside verified root, even with nested config.yml
        let allowed = guardWithRoots.validateTargetRecursively(skillDir, safetyProfile: .skillCopy)
        XCTAssertTrue(allowed.isAllowed, "expected .skillCopy to allow config.yml inside verified root, got \(String(describing: allowed.blockReason))")

        // Blocked when roots are empty (fail-closed)
        let emptyGuard = SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
        let blockedEmpty = emptyGuard.validateTarget(skillDir, safetyProfile: .skillCopy)
        XCTAssertEqual(blockedEmpty.localizedReason?.key, "safety.skillCopy.outsideRoot")

        // Still blocks hard-protected credentials (auth.json) and SQLite databases
        try Data("{\"token\":\"x\"}".utf8).write(to: skillDir.appendingPathComponent("auth.json"))
        let blockedCred = guardWithRoots.validateTargetRecursively(skillDir, safetyProfile: .skillCopy)
        XCTAssertFalse(blockedCred.isAllowed, ".skillCopy must still block auth.json")
    }

    func testSkillCopyBlocksRegularFileSymlinkAndMissingPathInsideVerifiedRoot() throws {
        let sandbox = try makeSkillMountFixture()
        defer { sandbox.cleanup() }
        let platform = HostPlatformAdapter.shared
        let guardWithRoots = SafetyGuard(platform: platform, homeDirectory: sandbox.homeURL)
            .withSkillMountRoots(traeRootKey(sandbox, platform))

        let skillsRoot = sandbox.homeURL.appendingPathComponent(".trae/skills", isDirectory: true)

        // 1. Regular file inside verified skillsRoot must be blocked fail-closed.
        let regularFile = skillsRoot.appendingPathComponent("notes.txt", isDirectory: false)
        try Data("plain file".utf8).write(to: regularFile)
        let fileDecision = guardWithRoots.validateTarget(regularFile, safetyProfile: .skillCopy)
        XCTAssertFalse(fileDecision.isAllowed)
        XCTAssertEqual(fileDecision.localizedReason?.key, "safety.skillCopy.notDirectory")

        // 2. Missing path inside verified skillsRoot must be blocked fail-closed.
        let missingPath = skillsRoot.appendingPathComponent("does-not-exist", isDirectory: true)
        let missingDecision = guardWithRoots.validateTarget(missingPath, safetyProfile: .skillCopy)
        XCTAssertFalse(missingDecision.isAllowed)
        XCTAssertEqual(missingDecision.localizedReason?.key, "safety.skillCopy.notDirectory")

        // 3. Same-root POSIX symlink inside verified skillsRoot must be blocked fail-closed.
        #if !os(Windows)
        let realTarget = skillsRoot.appendingPathComponent("real-dir", isDirectory: true)
        let sameRootLink = skillsRoot.appendingPathComponent("link-to-real")
        try FileManager.default.createSymbolicLink(atPath: sameRootLink.path, withDestinationPath: realTarget.lastPathComponent)
        let linkDecision = guardWithRoots.validateTarget(sameRootLink, safetyProfile: .skillCopy)
        XCTAssertFalse(linkDecision.isAllowed)
        XCTAssertEqual(linkDecision.localizedReason?.key, "safety.skillCopy.symlinkBlocked")
        #endif
    }

    func testRiskOverrideProtectsVersionedCodexStateDatabaseAndSidecars() throws {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let file = try sandbox.createFile(relativeToHome: ".codex/state_5.sqlite\(suffix)", byteCount: 16)
            XCTAssertFalse(safetyGuard.validateUserOverrideTarget(file).isAllowed)
        }
    }

    // MARK: - .devCache

    func testDevCacheProfileExemptsDescendantHeuristicsWhileKeepingHardInvariants() throws {
        // Target-root protections stay intact under .devCache
        XCTAssertFalse(safetyGuard.validateTarget(sandbox.homeURL, safetyProfile: .devCache).isAllowed)
        let clientRoot = try sandbox.createDirectory(relativeToHome: ".claude")
        XCTAssertFalse(safetyGuard.validateTarget(clientRoot, safetyProfile: .devCache).isAllowed)
        #if !os(Windows)
        XCTAssertFalse(safetyGuard.validateTarget(URL(fileURLWithPath: "/etc"), safetyProfile: .devCache).isAllowed)
        #endif

        // Real-world dev cache descendants pass under .devCache (while failing .standard)
        let cacheRoot = try sandbox.createDirectory(relativeToHome: "dev-cache/target")
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/autogenerated/commands/foo.rs", byteCount: 64)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/.git/config", byteCount: 32)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/hooks/pre-push", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/config.toml", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/settings.json", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/passwords.rs", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/cert.pem", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/.env", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/cache.db", byteCount: 16)
        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/.cargo-lock", byteCount: 0)

        XCTAssertFalse(safetyGuard.validateTargetRecursively(cacheRoot, safetyProfile: .standard).isAllowed)
        XCTAssertTrue(safetyGuard.validateTargetRecursively(cacheRoot, safetyProfile: .devCache).isAllowed)

        // Internal symlink to a heuristic filename (e.g., apikey.js) is allowed under .devCache
        #if !os(Windows)
        let targetJs = try sandbox.createFile(relativeToHome: "dev-cache/target/deps/apikey.js", byteCount: 24)
        _ = try sandbox.createSymlink(relativeToHome: "dev-cache/target/bin-link", destination: targetJs)
        XCTAssertTrue(safetyGuard.validateTargetRecursively(cacheRoot, safetyProfile: .devCache).isAllowed)
        #endif

        // Hard invariants remain enforced: .ssh, .sock, and symlink-to-.ssh are still blocked
        let sockFile = try sandbox.createFile(relativeToHome: "dev-cache/target/agent.sock", byteCount: 8)
        XCTAssertFalse(safetyGuard.validateTargetRecursively(cacheRoot, safetyProfile: .devCache).isAllowed)
        try FileManager.default.removeItem(at: sockFile)

        #if !os(Windows)
        let sshKey = try sandbox.createFile(relativeToHome: ".ssh/id_ed25519", byteCount: 32)
        let sshLink = try sandbox.createSymlink(relativeToHome: "dev-cache/target/ssh-link", destination: sshKey)
        XCTAssertFalse(safetyGuard.validateTargetRecursively(cacheRoot, safetyProfile: .devCache).isAllowed)
        try FileManager.default.removeItem(at: sshLink)
        #endif

        _ = try sandbox.createFile(relativeToHome: "dev-cache/target/nested/.gnupg/pubring.kbx", byteCount: 16)
        XCTAssertFalse(safetyGuard.validateTargetRecursively(cacheRoot, safetyProfile: .devCache).isAllowed)
    }

    // MARK: - Security Audit Regressions

    func testBlockedSystemExactRootsAndCaseInsensitiveMatching() {
        #if !os(Windows)
        let macPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .macos,
            homeDirectory: sandbox.homeURL
        )
        let macGuard = SafetyGuard(platform: macPlatform, homeDirectory: sandbox.homeURL)

        for exactRoot in [
            "/Library/Preferences",
            "/Library/Keychains",
            "/private/var/db",
            "/var/db",
            "/private/var/root",
            "/var/root",
            "/LIBRARY/PREFERENCES",
            "/SYSTEM/nonexistent-security-probe",
            "/PRIVATE/VAR/ROOT/sub"
        ] {
            let url = URL(fileURLWithPath: exactRoot)
            XCTAssertFalse(macGuard.validateTarget(url).isAllowed, "validateTarget must block \(exactRoot)")
            XCTAssertFalse(macGuard.validateBuiltInContainer(url).isAllowed, "validateBuiltInContainer must block \(exactRoot)")
            XCTAssertFalse(macGuard.validateRepoScanRoot(url).isAllowed, "validateRepoScanRoot must block \(exactRoot)")
            XCTAssertFalse(macGuard.validateUninstallTarget(url).isAllowed, "validateUninstallTarget must block \(exactRoot)")
        }
        #endif
    }

    func testValidateBuiltInContainerBlocksGenericUserAndAppRoots() throws {
        for genericRoot in [
            "Desktop",
            "Documents",
            "Downloads",
            "Library",
            "Library/Application Support",
            ".config",
            ".local/share"
        ] {
            let dir = try sandbox.createDirectory(relativeToHome: genericRoot)
            XCTAssertFalse(
                safetyGuard.validateBuiltInContainer(dir).isAllowed,
                "validateBuiltInContainer must block generic container root ~/\(genericRoot)"
            )
        }

        // Built-in client-specific roots remain allowed for validateBuiltInContainer (whole-root deletion still blocked by validateTarget)
        let claudeRoot = try sandbox.createDirectory(relativeToHome: ".claude")
        XCTAssertTrue(safetyGuard.validateBuiltInContainer(claudeRoot).isAllowed)
        XCTAssertFalse(safetyGuard.validateTarget(claudeRoot).isAllowed)
    }

    func testRecursiveValidationFailsClosedOnCancellation() throws {
        let dir = try sandbox.createDirectory(relativeToHome: "Library/Caches/TestApp/nested")
        _ = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/nested/blob.bin", byteCount: 32)

        let targetDecision = safetyGuard.validateTargetRecursively(dir, isCancelled: { true })
        XCTAssertFalse(targetDecision.isAllowed)
        XCTAssertEqual(targetDecision.localizedReason?.key, "safety.cancelled")

        let uninstallDecision = safetyGuard.validateUninstallTargetRecursively(dir, isCancelled: { true })
        XCTAssertFalse(uninstallDecision.isAllowed)
        XCTAssertEqual(uninstallDecision.localizedReason?.key, "safety.cancelled")
    }

    func testFuzzyCredentialKeywordsIgnorePureStaticAssetsWhileKeepingRealCredentialsBlocked() throws {
        let iconSVG = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/password-eye.svg", byteCount: 64)
        let oauthIcon = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/oauth-badge.png", byteCount: 64)
        let oauthTypes = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/oauth.d.ts", byteCount: 64)
        XCTAssertTrue(safetyGuard.validateTarget(iconSVG).isAllowed)
        XCTAssertTrue(safetyGuard.validateTarget(oauthIcon).isAllowed)
        XCTAssertTrue(safetyGuard.validateTarget(oauthTypes).isAllowed)

        // Real credential files, prefixes, extensions, and text/json/config keyword matches remain blocked
        let secretJSON = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/api_key.json", byteCount: 64)
        let oauthTXT = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/oauth_tokens.txt", byteCount: 64)
        let pemFile = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/cert.pem", byteCount: 64)
        let envLocal = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/.env.local", byteCount: 64)
        XCTAssertFalse(safetyGuard.validateTarget(secretJSON).isAllowed)
        XCTAssertFalse(safetyGuard.validateTarget(oauthTXT).isAllowed)
        XCTAssertFalse(safetyGuard.validateTarget(pemFile).isAllowed)
        XCTAssertFalse(safetyGuard.validateTarget(envLocal).isAllowed)
    }

    func testRebuildableSystemCacheDirectoriesAllowProtectedSubdirNamesOnLinuxAndWindows() throws {
        // Linux: ~/.cache/app/databases is inside rebuildable XDG cache, ~/.config/app/databases stays blocked
        let linuxPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .linux,
            homeDirectory: sandbox.homeURL
        )
        let linuxGuard = SafetyGuard(platform: linuxPlatform, homeDirectory: sandbox.homeURL)
        let linuxCacheDB = try sandbox.createDirectory(relativeToHome: ".cache/demo-app/databases")
        let linuxConfigDB = try sandbox.createDirectory(relativeToHome: ".config/demo-app/databases")
        XCTAssertTrue(linuxGuard.validateTarget(linuxCacheDB).isAllowed)
        XCTAssertFalse(linuxGuard.validateTarget(linuxConfigDB).isAllowed)

        // Windows: LocalAppData/App/Cache/databases and LocalAppData/Temp/App/databases are allowed; LocalAppData/App/databases stays blocked
        let windowsPlatform = SandboxPlatformAdapter(
            wrapping: HostPlatformAdapter.shared,
            platform: .windows,
            homeDirectory: sandbox.homeURL
        )
        let windowsGuard = SafetyGuard(platform: windowsPlatform, homeDirectory: sandbox.homeURL)
        let winCacheDB = try sandbox.createDirectory(relativeToHome: "AppData/Local/DemoApp/Cache/databases")
        let winTempDB = try sandbox.createDirectory(relativeToHome: "AppData/Local/Temp/DemoApp/databases")
        let winDataDB = try sandbox.createDirectory(relativeToHome: "AppData/Local/DemoApp/databases")
        XCTAssertTrue(windowsGuard.validateTarget(winCacheDB).isAllowed)
        XCTAssertTrue(windowsGuard.validateTarget(winTempDB).isAllowed)
        XCTAssertFalse(windowsGuard.validateTarget(winDataDB).isAllowed)
    }

    #if !os(Windows)
    func testActiveFileLockDetectsSharedFlock() throws {
        let lockedFile = try sandbox.createFile(relativeToHome: "Library/Caches/TestApp/shared-locked.lock", byteCount: 16)
        let fd = open(lockedFile.path, O_RDONLY)
        XCTAssertGreaterThanOrEqual(fd, 0)
        defer {
            if fd >= 0 {
                _ = flock(fd, LOCK_UN)
                close(fd)
            }
        }
        XCTAssertEqual(flock(fd, LOCK_SH | LOCK_NB), 0)
        XCTAssertTrue(
            HostPlatformAdapter.shared.hasActiveFileLock(at: lockedFile),
            "Active LOCK_SH flock held by another file description must be detected"
        )
    }
    #endif
}
