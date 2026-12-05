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
            XCTAssertFalse(
                safetyGuard.validateCustomDirectoryRoot(root).isAllowed,
                "客户端根目录不应允许直接作为自定义扫描根目录：\(root.path)"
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

    /// 目标的严格祖先（不含自身）里是否有符号链接/重解析点。Windows CI 沙箱路径里可能含重解析点，
    /// 此时 `validateBasePath` 会先于 `.skillMount` 档位判定拦截，拦截键与档位无关。
    private func pathAncestorsContainReparsePoint(_ url: URL, platform: any PlatformAdapter) -> Bool {
        var current = url.deletingLastPathComponent()
        while !PlatformPath.isRoot(PlatformPath.normalize(current)) {
            if let identity = try? platform.identity(at: current), identity.kind.isLinkOrReparsePoint {
                return true
            }
            let parent = current.deletingLastPathComponent()
            if parent == current { break }
            current = parent
        }
        return false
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
        // 不变量：Windows 上 `.skillMount` 绝不放行重解析点。拦截键取决于沙箱路径：
        // 若路径祖先本身含重解析点（如 CI 的 D:\a\...），`validateBasePath` 会先于档位判定返回
        // `pathContainsReparse`；否则由 `.skillMount` 自身返回 `reparseProtected`。
        XCTAssertFalse(decision.isAllowed, "Windows 上 .skillMount 不得放行重解析点")
        if !pathAncestorsContainReparsePoint(junction, platform: platform) {
            XCTAssertEqual(decision.localizedReason?.key, "safety.windows.reparseProtected")
        }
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
}
